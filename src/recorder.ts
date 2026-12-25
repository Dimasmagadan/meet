import chalk from "chalk";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, basename, join } from "node:path";
import type { Session, Config, TranscriptEntry } from "./types.js";
import { Pipeline } from "./pipeline.js";
import { appendEntry, chunkToTimestamp, entriesFromSession } from "./assembler.js";
import { AttentionMonitor, buildRecap, formatRecap, sendMacNotification, sendPlainNotification } from "./attention.js";
import { calendarCapConfig, decideAutoStop } from "./auto-stop.js";
import { runOpencodeQuestion } from "./opencode.js";
import { runTagPicker, writeMetaFile, readTagsState, hasTagCaseInsensitive } from "./tags.js";
import { parseCaptureLine, isChunkFinalized, eventMessage } from "./capture-events.js";
import { writeActiveRecordingLock, clearActiveRecordingLock } from "./locks.js";
import { getCaptureBinPath, writeAtomic, createWarnOnce, spawnBackgroundFinalizer } from "./storage.js";
import { SummaryScheduler, summaryOutputPath } from "./summary.js";
import { getSystemPressure } from "./system-monitor.js";
import { flushNoteMarkers, notesOutputPath } from "./notes.js";
import { existsSync, readFileSync, unlinkSync, renameSync } from "node:fs";

export interface RecorderOptions {
  silenceTimeout: number;
  maxDurationMinutes: number;
  noTextTimeoutMinutes: number;
  voiceProcessing: boolean;
  headless: boolean;
  calendarHardCapMinutes?: number;
  // Test seams (P2-5, SPEC_SAFETY_NET_2026-10-31 §5.1): the capture spawn and
  // the background-finalizer spawn are injectable so tests can simulate a
  // capture dying mid-startup without real processes. Defaults are the real
  // spawners — zero change elsewhere.
  spawnCapture?: typeof spawn;
  captureBinPath?: string;
  spawnFinalizer?: (sessionDir: string) => number | undefined;
}

export class Recorder {
  private session: Session;
  private config: Config;
  private opts: RecorderOptions;
  private pipeline: Pipeline;
  private captureProcess: ChildProcess | null = null;
  private captureExited = false;
  private micChunks = 0;
  private sysChunks = 0;
  private autoStopReason: Session["autoStopReason"] = null;
  private manualCapOverride = false;
  private hardCapWarningSent = false;
  private autoExtendCount = 0;
  private readonly capConfig: ReturnType<typeof calendarCapConfig>;
  private shuttingDown = false;
  private statusInterval: ReturnType<typeof setInterval> | null = null;
  private opencodeRunning = false;
  private paused = false;
  private pausedAccumMs = 0;
  private pauseStartedAt: number | null = null;
  private readonly startedAt: Date;
  private outputFile: string;
  private startNextMeeting = false;
  private resolveRun: (() => void) | null = null;
  private sigintHandler: (() => void) | null = null;
  private sigtermHandler: (() => void) | null = null;
  private sigusr1Handler: (() => void) | null = null;
  private sigusr2Handler: (() => void) | null = null;
  private sigwinchHandler: (() => void) | null = null;
  private stdinDataHandler: ((data: Buffer) => void) | null = null;
  private warn = createWarnOnce();
  private attention: AttentionMonitor;
  private summaryScheduler: SummaryScheduler | null;

  constructor(session: Session, config: Config, opts: RecorderOptions) {
    this.session = session;
    this.config = config;
    this.capConfig = calendarCapConfig(config);
    this.opts = opts;
    this.startedAt = new Date(session.startedAt);
    this.outputFile = session.outputFile;
    this.pipeline = new Pipeline(session);
    this.attention = new AttentionMonitor(session);
    this.summaryScheduler = config.summaryEnabled
      ? new SummaryScheduler({
          session,
          outputFile: summaryOutputPath(session),
          intervalChunks: config.summaryIntervalChunks,
          catchupIntervalMs: config.summaryCatchupIntervalMs,
          minEntries: config.summaryMinEntries,
          topN: config.summaryTopN,
          maxWindowEntries: config.summaryWindowMaxEntries,
          getEntries: () => entriesFromSession(this.session, this.pipeline.getResults()),
          getPressure: () => getSystemPressure({
            cpuThresholdLoad: config.summaryCpuThresholdLoad,
            memThresholdMb: config.summaryMemThresholdMb,
          }),
          warn: (msg, err) => this.warn(msg, err),
        })
      : null;
  }

  async run(): Promise<{ startNextMeeting: boolean }> {
    this.initPipeline();
    await this.startCapture();

    // P2-5: covers the spawn-to-listener gap completely. A capture that died
    // while startCapture's awaits were still in flight (TCC denial, macOS
    // < 14.2, crash) has either set captureExited via the now-early-attached
    // exit handler or already carries a non-null exitCode — run() must settle
    // instead of hanging (no-text timeout can't fire while
    // latestProcessedOffsetSeconds stays 0) until max-duration, forever with
    // --max-duration 0.
    if (this.captureExited || this.captureProcess?.exitCode !== null) {
      // Awaited, not fire-and-forget (CI_LINUX_FINDINGS §4): run() resolving
      // while shutdown is still mutating world state made the P2-5 "settles
      // with exit code 0" contract degrade to "first exit call wins" — in an
      // embed/test context (stubbed process.exit) the caller can observe the
      // half-shutdown recorder.
      await this.shutdown();
      return { startNextMeeting: this.startNextMeeting };
    }

    await new Promise<void>((resolve) => {
      this.resolveRun = resolve;
      this.captureProcess?.on("exit", () => {
        // Only auto-trigger if capture exited on its own (not via our stopCapture).
        if (!this.shuttingDown) {
          this.shutdown().then(resolve);
        }
        // If shuttingDown, doStop*/nextMeeting will call resolveRun themselves.
      });
    });

    return { startNextMeeting: this.startNextMeeting };
  }

  private initPipeline(): void {
    this.pipeline.setTranscribeCallback((source, index, text, speaker) => {
      // Chunk indices are 1-based (mic-001/sys-001), so chunk 1 starts at
      // session t=0 — the same convention as assembler.chunkToTimestamp.
      // Off-by-one here would shift the no-text clock by a whole chunk.
      const chunkOffset = (index - 1) * this.session.chunkDurationSeconds;
      this.session.latestProcessedOffsetSeconds = Math.max(
        this.session.latestProcessedOffsetSeconds,
        chunkOffset,
      );

      if (text && text.trim()) {
        this.session.hasMeaningfulText = true;
        this.session.lastMeaningfulTextAtOffsetSeconds = chunkOffset;
      }

      if (!text) return;

      const timestamp = chunkToTimestamp(
        index,
        this.session.chunkDurationSeconds,
        this.session.startedAt,
      );
      const entry: TranscriptEntry = { source, chunkIndex: index, timestamp, text, ...(speaker ? { speaker } : {}) };
      appendEntry(this.outputFile, entry).catch((err) => this.warn("transcript append failed", err));

      this.summaryScheduler?.onChunk(source, index);

      if (source === "sys" && !this.shuttingDown && !this.paused) {
        const alert = this.attention.check(index, text, () =>
          entriesFromSession(this.session, this.pipeline.getResults())
        );
        if (alert) {
          const entries = entriesFromSession(this.session, this.pipeline.getResults());
          process.stdout.write("\n");
          console.log(formatRecap(alert, buildRecap(entries, index, alert.recapEntries)));
          sendMacNotification(alert, this.config.attentionSound).catch((err) => this.warn("notification failed", err));
        }
      }
    });

    this.pipeline.initHealthMonitor(this.config);
    this.pipeline.setHealthWarningCallback((warning) => {
      process.stdout.write("\n");
      console.log(chalk.yellow(`[health] ${warning.message}`));
    });

    this.pipeline.start();
    this.setupSignalHandlers();
  }

  private async startCapture(): Promise<void> {
    const captureBin = this.opts.captureBinPath ?? getCaptureBinPath(this.config);
    const spawnCapture = this.opts.spawnCapture ?? spawn;
    const captureArgs = [
      "--output-dir", this.session.sessionDir,
      "--chunk-duration", String(this.config.chunkDurationSeconds),
      "--mode", this.session.mode,
      "--silence-timeout", String(this.opts.silenceTimeout),
    ];
    if (this.opts.voiceProcessing) captureArgs.push("--voice-processing");

    let captureProcess: ChildProcess;
    try {
      captureProcess = spawnCapture(captureBin, captureArgs, {
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      this.handleCaptureStartFailure(err, null);
      return;
    }

    // spawn() reports async failures (ENOENT/EACCES — the binary missing or
    // not executable) as an 'error' event, not a throw. Without a listener
    // Node re-throws it as an uncaught exception, and the session.json + lock
    // already written for this capture stay on disk pointing at a capture
    // that never started — invisible to classifyRecordingSessions' orphan
    // check because no capture process is running.
    captureProcess.on("error", (err) => {
      this.handleCaptureStartFailure(err, captureProcess);
    });

    // P2-5: the exit handler attaches immediately after spawn, BEFORE any
    // await — the old code attached it two awaits later (session.json + lock
    // writes), so a capture dying inside that window was missed by both
    // listeners and run() never settled.
    captureProcess.on("exit", (code) => {
      this.captureExited = true;
      if (code && code !== 0) {
        console.log(chalk.red(`AudioCapture exited with code ${code}`));
      }
    });

    try {
      this.captureProcess = captureProcess;
      this.session.capturePid = captureProcess.pid ?? null;
      // Awaited (N6): startCapture used to be sync and fire this without
      // await, so a disk-full rejection bypassed the catch below entirely —
      // it surfaced as an unhandled rejection (crashing Node >=15) instead of
      // the kill-child-and-clear-lock handling handleCaptureStartFailure does.
      await writeAtomic(
        join(this.session.sessionDir, "session.json"),
        JSON.stringify(this.session, null, 2),
      );
      writeActiveRecordingLock(this.session);

      captureProcess.stderr?.on("data", (data: Buffer) => {
        const text = data.toString();
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const parsed = parseCaptureLine(line);
          if (parsed) {
            if (parsed.type === "json") {
              const ev = parsed.event;
              if (isChunkFinalized(ev)) {
                if (ev.source === "mic") this.micChunks++;
                else this.sysChunks++;
              } else if (ev.level === "warning" || ev.level === "error") {
                process.stdout.write("\n");
                console.log(chalk.gray(`[capture] ${eventMessage(ev)}`));
              }
            } else {
              if (parsed.finalized.source === "mic") this.micChunks++;
              else this.sysChunks++;
            }
          } else if (
            line.includes("failed") ||
            line.includes("timeout") ||
            line.includes("stopped") ||
            line.includes("error")
          ) {
            process.stdout.write("\n");
            console.log(chalk.gray(`[capture] ${line}`));
          }
        }
      });
    } catch (err) {
      // A disk-full (or other write failure) here leaves the child capture
      // already running with no lock on disk — an orphan no later `meet start`
      // can detect. Kill the child before exiting so it can't keep recording
      // into a session nobody owns.
      this.handleCaptureStartFailure(err, captureProcess);
    }
  }

  private handleCaptureStartFailure(err: unknown, captureProcess: ChildProcess | null): never {
    console.log(chalk.red(`Failed to start AudioCapture: ${err}`));
    if (captureProcess) {
      try { captureProcess.kill("SIGKILL"); } catch {}
    }
    clearActiveRecordingLock();
    process.exit(1);
  }

  private async stopCapture(forceAfterMs = 5000): Promise<void> {
    if (!this.captureProcess || this.captureExited) return;
    this.captureProcess.kill("SIGINT");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.captureProcess?.kill("SIGKILL");
        resolve();
      }, forceAfterMs);
      this.captureProcess?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private async stopRecording(): Promise<void> {
    this.stopStatus();
    process.stdout.write("\n");
    console.log(chalk.yellow("Stopping recording..."));

    await this.stopCapture();
    // The menu bar may have dropped a retitle marker immediately before SIGINT.
    // Apply it while this process still owns the active lock, and persist the new
    // output path before the finalizer gets a chance to read session.json.
    await this.applyPendingRetitle();
    // Last call for the status tick: a note saved right before Stop would
    // otherwise sit in the session dir until the finalizer deletes it.
    this.applyPendingNotes();
    clearActiveRecordingLock();

    // Persist "stopped" only after the capture is down and the lock is
    // released. A SIGKILL inside that window otherwise leaves a live capture
    // plus a session.json whose status is "stopped" — and "stopped" falls
    // straight through classifyRecordingSessions to "stale", so `meet start`
    // would print a finalize hint instead of flagging the orphaned capture
    // that is still recording. With "recording" still on disk, the same
    // SIGKILL classifies correctly as an orphan (capturePid alive).
    this.session.status = "stopped";
    await writeAtomic(
      join(this.session.sessionDir, "session.json"),
      JSON.stringify(this.session, null, 2),
    );
  }

  private cleanup(): void {
    if (this.sigintHandler) {
      process.removeListener("SIGINT", this.sigintHandler);
      this.sigintHandler = null;
    }
    if (this.sigtermHandler) {
      process.removeListener("SIGTERM", this.sigtermHandler);
      this.sigtermHandler = null;
    }
    if (this.sigusr1Handler) {
      process.removeListener("SIGUSR1", this.sigusr1Handler);
      this.sigusr1Handler = null;
    }
    if (this.sigusr2Handler) {
      process.removeListener("SIGUSR2", this.sigusr2Handler);
      this.sigusr2Handler = null;
    }
    if (this.sigwinchHandler) {
      process.removeListener("SIGWINCH", this.sigwinchHandler);
      this.sigwinchHandler = null;
    }
    if (this.stdinDataHandler && process.stdin.isTTY) {
      process.stdin.removeListener("data", this.stdinDataHandler);
      this.stdinDataHandler = null;
      process.stdin.setRawMode(false);
    }
    this.pipeline.close().catch(() => {});
  }

  private async promptTags(): Promise<void> {
    this.applyPendingTags(); // catch anything queued in the last <5s before stop
    const existing = this.session.tags ?? [];
    let picked: string[] = [];
    if (!this.opts.headless && process.stdin.isTTY) {
      try {
        picked = await runTagPicker(this.session, { note: "Final transcription running in background…" });
      } catch {
        process.stdout.write(chalk.gray("(tag picker skipped)\n"));
      }
    }

    const finalTags = [...existing];
    for (const tag of picked) {
      if (!hasTagCaseInsensitive(finalTags, tag)) finalTags.push(tag);
    }

    if (finalTags.length > 0) {
      this.session.tags = finalTags;
      await writeAtomic(
        join(this.session.sessionDir, "session.json"),
        JSON.stringify(this.session, null, 2),
      );
      console.log(chalk.green(`Tags: ${finalTags.join(", ")}`));
    } else if (!this.opts.headless && process.stdin.isTTY) {
      console.log(chalk.gray("(no tags added)"));
    }

    // Always persist meta.md so the dashboard sees this meeting and any
    // captured git context (L1) lands as a "- Repo:" line. Previously this
    // was skipped when no tags were picked or in headless mode, leaving
    // tag-less meetings invisible to `meet dashboard`.
    await writeMetaFile(this.session, finalTags);
  }

  // The menu bar's tag pickers (mid-call "Add Tag…" and Stop) always submit their full
  // checked selection via `meet tag`, which replaces tags-state.json wholesale — so this
  // just mirrors that file into session.tags, it never merges or appends.
  private applyPendingTags(): void {
    const incoming = readTagsState(this.session.sessionDir);
    const current = this.session.tags ?? [];
    const unchanged = incoming.length === current.length && incoming.every((t, i) => t === current[i]);
    if (unchanged) return;

    this.session.tags = incoming;
    void writeAtomic(
      join(this.session.sessionDir, "session.json"),
      JSON.stringify(this.session, null, 2),
    )
      .then(() => {
        if (incoming.length > 0) {
          process.stdout.write(`\n${chalk.green(`Tags: ${incoming.join(", ")}`)}\n`);
        }
      })
      .catch((err) => this.warn("session.json tags write failed", err));
  }

  // Applies a pending `meet retitle` request dropped by the menu bar (mirrors
  // applyPendingTags' marker-file handoff). The Recorder is the only process
  // that can safely move its own output folder without racing its own writes,
  // so the short-lived `retitle` CLI only writes the marker; this does the move.
  private async applyPendingRetitle(): Promise<void> {
    const markerPath = join(this.session.sessionDir, "retitle-request.json");
    if (!existsSync(markerPath)) return;

    let marker: RetitleMarker;
    try {
      marker = JSON.parse(readFileSync(markerPath, "utf-8"));
    } catch {
      try { unlinkSync(markerPath); } catch {}
      return;
    }

    const { noop, newOutputFile } = planRetitle(this.outputFile, marker);
    if (noop) {
      try { unlinkSync(markerPath); } catch {}
      return;
    }

    const oldMeetingDir = dirname(this.outputFile);
    const newMeetingDir = dirname(newOutputFile);

    // Belt-and-braces pre-check: renameSync onto an existing non-empty directory
    // throws ENOTEMPTY/EEXIST, reachable whenever two meetings in the same
    // wall-clock minute slug identically. Losing the live recording over a
    // cosmetic rename is worse than just keeping the old path.
    if (existsSync(newMeetingDir)) {
      this.warn("retitle: target folder already exists, keeping old path", newMeetingDir);
      try { unlinkSync(markerPath); } catch {}
      return;
    }

    try {
      renameSync(oldMeetingDir, newMeetingDir);
    } catch (err) {
      this.warn("retitle: rename failed, keeping old path", err);
      try { unlinkSync(markerPath); } catch {}
      return;
    }

    this.session.title = marker.title;
    this.outputFile = newOutputFile;
    this.session.outputFile = newOutputFile;
    this.summaryScheduler?.setOutputFile(summaryOutputPath(this.session));

    await writeAtomic(
      join(this.session.sessionDir, "session.json"),
      JSON.stringify(this.session, null, 2),
    );
    writeActiveRecordingLock(this.session);

    try { unlinkSync(markerPath); } catch {}

    process.stdout.write(`\n${chalk.green(`Renamed to "${marker.title}"`)}\n`);
  }

  // Applies note markers dropped by the menu bar's notch panel ("Заметка").
  // Sync on purpose: it runs in the same status tick as applyPendingRetitle's
  // folder rename, and an awaited append could land in a path being moved.
  private applyPendingNotes(): void {
    try {
      const written = flushNoteMarkers(this.session.sessionDir, this.outputFile, this.session.startedAt);
      if (written > 0) {
        const count = written === 1 ? "Note" : `Notes (${written})`;
        process.stdout.write(`\n${chalk.green(`${count} saved → ${notesOutputPath(this.outputFile)}`)}\n`);
      }
    } catch (err) {
      this.warn("notes flush failed", err);
    }
  }

  // Applies a pending `meet ask` request dropped by the notch panel's Ask AI mode
  // (mirrors applyPendingRetitle's marker-file handoff). Fire-and-forget: the
  // surrounding 5s status tick is synchronous and must not block for up to 60s.
  // If opencodeRunning (interactive `a` hotkey or a prior ask) or shuttingDown,
  // leave the marker in place — next tick picks it up (Rev 1's read-delete-run
  // bug silently ate any question that arrived while the guard was held).
  private applyPendingAskQuestion(): void {
    if (this.opencodeRunning || this.shuttingDown) return;

    const marker = readAskMarker(this.session.sessionDir);
    if (!marker) return;

    // Read + delete the marker, set the guard, run fire-and-forget.
    const markerPath = join(this.session.sessionDir, "ask-request.json");
    try { unlinkSync(markerPath); } catch {}

    this.opencodeRunning = true;
    const responsePath = join(this.session.sessionDir, "ask-response.json");

    runOpencodeQuestion(this.config, this.outputFile, this.session.title, marker.question)
      .then((answer) => {
        writeAtomic(responsePath, JSON.stringify({ id: marker.id, answer }))
          .catch((err) => this.warn("ask-response write failed", err));
      })
      .catch((err) => {
        writeAtomic(responsePath, JSON.stringify({ id: marker.id, error: formatError(err) }))
          .catch((e) => this.warn("ask-response write failed", e));
      })
      .finally(() => {
        this.opencodeRunning = false;
      });
  }

  // q / SIGINT / auto-stop: background everything, return to shell.
  private async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    try {
      await this.stopRecording();
      if (this.autoStopReason) {
        const label = this.autoStopReason === "max_duration" ? "max duration"
          : this.autoStopReason === "calendar_hard_cap" ? "calendar hard limit" : "no text timeout";
        console.log(chalk.yellow(`Auto-stopped (${label}).`));
      }
      await this.summaryScheduler?.flush();
      await this.promptTags();
      // Must finish before the finalizer (a separate process) starts reading/
      // mutating the same session.json + entries.jsonl this pipeline instance
      // may still be mid-write to.
      await this.pipeline.close();
      const finalizerPid = (this.opts.spawnFinalizer ?? spawnBackgroundFinalizer)(this.session.sessionDir);
      if (finalizerPid === undefined) {
        console.log(chalk.red(`Background finalizer failed to start (node binary or entry point missing) — run \`meet finalize ${this.session.sessionDir}\` manually`));
      } else {
        console.log(chalk.green(`Finalizer started in background (meet status to check)`));
      }
      console.log(chalk.gray(`Transcript: ${this.outputFile}`));
      process.exit(0);
    } catch (err) {
      // Best-effort watcher close (CI_LINUX_FINDINGS §4): any throw after
      // stopRecording() — the meta.md write included — must not leave the
      // chokidar watcher open. Production hard-exits right below so it was
      // invisible; an embed/test context (stubbed process.exit) wedges the
      // event loop on the leaked handle.
      await this.pipeline.close().catch(() => {});
      console.log(chalk.red(`Failed: ${formatError(err)}`));
      console.log(chalk.yellow(`Recoverable session: ${this.session.sessionDir}`));
      process.exit(1);
    }
  }

  // Shared by s/n/p hotkeys: the notch panel's Ask AI mode lifts opencodeRunning for
  // up to 60s, during which these hotkeys silently no-op'd. Print a visible reason
  // instead of leaving the user wondering why nothing happened.
  private opencodeBusy(): boolean {
    if (this.opencodeRunning) {
      process.stdout.write(`\n${chalk.gray("opencode is running, wait…")}\n`);
      return true;
    }
    return false;
  }

  // s: drain small model inline, then background big-model pass.
  private async stopAndFinalizeForeground(): Promise<void> {
    if (this.shuttingDown || this.opencodeBusy()) return;
    this.shuttingDown = true;

    try {
      await this.stopRecording();

      console.log(chalk.yellow("Finishing live transcription..."));
      let latestMsg = "";
      const progressInterval = setInterval(() => {
        process.stdout.write(`\r${chalk.gray(latestMsg)}  `);
      }, 200);
      try {
        await this.pipeline.stop((progress) => {
          latestMsg = `Live pass: ${progress.done}/${progress.total}`;
        });
      } finally {
        clearInterval(progressInterval);
        process.stdout.write("\n");
      }

      await this.summaryScheduler?.flush();
      await this.promptTags();
      const finalizerPid = (this.opts.spawnFinalizer ?? spawnBackgroundFinalizer)(this.session.sessionDir);
      if (finalizerPid === undefined) {
        console.log(chalk.red(`Background finalizer failed to start (node binary or entry point missing) — run \`meet finalize ${this.session.sessionDir}\` manually`));
      } else {
        console.log(chalk.green(`Final pass running in background (meet status to check)`));
      }
      console.log(chalk.gray(`Transcript: ${this.outputFile}`));
      process.exit(0);
    } catch (err) {
      console.log(chalk.red(`Failed: ${formatError(err)}`));
      console.log(chalk.yellow(`Recoverable session: ${this.session.sessionDir}`));
      process.exit(1);
    }
  }

  // n: background everything, clean up listeners, return to start next meeting.
  private async nextMeeting(): Promise<void> {
    if (this.shuttingDown || this.opencodeBusy()) return;
    this.shuttingDown = true;
    this.startNextMeeting = true;

    try {
      await this.stopRecording();
      await this.summaryScheduler?.flush();
      await this.promptTags();
      // See shutdown()'s identical await: this must land before the detached
      // finalizer starts touching the same session files.
      await this.pipeline.close();
      const finalizerPid = (this.opts.spawnFinalizer ?? spawnBackgroundFinalizer)(this.session.sessionDir);
      if (finalizerPid === undefined) {
        console.log(chalk.red(`Background finalizer failed to start (node binary or entry point missing) — run \`meet finalize ${this.session.sessionDir}\` manually`));
      } else {
        console.log(chalk.green(`Finalizer running in background (meet status to check)`));
      }
    } catch (err) {
      console.log(chalk.red(`Failed: ${formatError(err)}`));
      this.startNextMeeting = false;
    } finally {
      this.cleanup();
      this.resolveRun?.();
    }
  }

  private effectiveElapsedMs(): number {
    return Date.now() - this.startedAt.getTime() - this.pausedAccumMs - (this.paused ? Date.now() - (this.pauseStartedAt ?? Date.now()) : 0);
  }

  private checkAutoStop(): void {
    if (this.shuttingDown || this.autoStopReason) return;

    const stats = this.pipeline.getStats();
    const decision = decideAutoStop({
      elapsedSec: this.effectiveElapsedMs() / 1000,
      noTextGapSec: this.noTextGapSec(),
      queueLagChunks: Math.max(0, this.micChunks + this.sysChunks - stats.totalDone),
      autoExtendCount: this.autoExtendCount,
      manualCapOverride: this.manualCapOverride,
      hardCapWarningSent: this.hardCapWarningSent,
    }, this.opts, this.capConfig);
    if (decision.kind === "stop") {
      this.autoStopReason = decision.reason;
      this.session.autoStopReason = decision.reason;
      const message = decision.reason === "calendar_hard_cap"
        ? "Calendar hard limit reached. Finalizing..."
        : decision.reason === "max_duration"
          ? `Max duration reached: ${this.opts.maxDurationMinutes} minutes. Finalizing...`
          : `No meaningful transcript for ${this.opts.noTextTimeoutMinutes} processed minutes. Finalizing...`;
      console.log(chalk.yellow(message));
      void this.shutdown();
      return;
    }
    if (decision.extension) {
      // P3 (§7 row 3): fractional caps (elapsedSec/60 + step) made formatClock
      // print raw fractions ("sec % 60" of 367.4 → "07:7.4"); round up to the
      // next whole minute.
      this.opts.maxDurationMinutes = Math.ceil(decision.extension.newMaxDurationMinutes);
      this.autoExtendCount++;
      console.log(chalk.green(`Calendar cap extended to ${this.opts.maxDurationMinutes}m (${decision.extension.cause})`));
    }
    if (decision.warning) {
      this.hardCapWarningSent = true;
      const message = `Calendar limit in ~${decision.warning.minutesLeft} min; recording may stop sooner on silence. Menu bar → Extend +15m to raise the limit.`;
      void sendPlainNotification("meet — calendar limit", message, "Glass")
        .catch((err) => this.warn("calendar cap notification failed", err));
    }
  }

  // Processed-seconds gap since the last meaningful transcript text. When no
  // text has ever arrived, the gap runs from the start of processing instead:
  // the timeout exists precisely for that case (dead/inaudible mic), and the
  // old hasMeaningfulText precondition made it unreachable then — the status
  // line just showed "no text: waiting" forever.
  private noTextGapSec(): number {
    const last = this.session.lastMeaningfulTextAtOffsetSeconds;
    if (this.session.hasMeaningfulText && last !== null) {
      return this.session.latestProcessedOffsetSeconds - last;
    }
    return this.session.latestProcessedOffsetSeconds;
  }

  private stopStatus(): void {
    if (this.statusInterval) {
      clearInterval(this.statusInterval);
      this.statusInterval = null;
    }
  }

  private startStatus(): void {
    if (this.statusInterval) return;
    this.statusInterval = setInterval(() => {
      const stats = this.pipeline.getStats();
      const elapsed = Math.floor(this.effectiveElapsedMs() / 1000);
      const mins = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const secs = String(elapsed % 60).padStart(2, "0");
      const now = new Date().toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
      });
      const lagChunks = this.micChunks + this.sysChunks - stats.totalDone;
      const lagStr = formatLagStatus(
        lagChunks,
        this.config.chunkDurationSeconds,
        this.config.liveQueueLagWarnChunks,
        chalk.yellow,
      );

      let capStr = "";
      if (this.opts.maxDurationMinutes > 0) {
        const remaining = Math.max(
          0,
          this.opts.maxDurationMinutes * 60 - elapsed,
        );
        capStr = ` | cap: ${formatClock(remaining)}`;
        if (this.capConfig.calendarCapAutoExtend && !this.manualCapOverride && this.autoExtendCount > 0 && this.opts.calendarHardCapMinutes !== undefined) {
          capStr = ` | cap: ${formatClock(remaining)} (ext, hard ${formatClock(Math.max(0, this.opts.calendarHardCapMinutes * 60 - elapsed))})`;
        }
      }

      let noTextStr = "";
      if (this.opts.noTextTimeoutMinutes > 0) {
        // Counts down even before any text arrives (see noTextGapSec) —
        // "no text: waiting" was a dead state the timeout never escaped.
        const remaining = Math.max(
          0,
          this.opts.noTextTimeoutMinutes * 60 - this.noTextGapSec(),
        );
        noTextStr = ` | no text: ${formatClock(remaining)}`;
      }

      const status = this.paused ? chalk.yellow("PAUSED") : chalk.cyan(`Recording ${mins}:${secs}`);
      const summarySuffix = this.formatSummaryStatusSuffix();
      process.stdout.write(
        `\r${status} | chunks: mic ${this.micChunks}, sys ${this.sysChunks} | transcribed: ${stats.totalDone} | ${lagStr}${capStr}${noTextStr}${summarySuffix} | ${now}  `,
      );

      this.applyPendingTags();
      this.applyPendingNotes();
      void this.applyPendingRetitle().catch((err) => this.warn("pending retitle failed", err));
      this.applyPendingAskQuestion();
      this.checkAutoStop();
    }, 5000);
  }

  private formatSummaryStatusSuffix(): string {
    const sched = this.summaryScheduler;
    if (!sched) return ""; // --no-summary: feature is off, no suffix at all
    if (sched.isDisabled()) return " | summary: error"; // runtime crash, distinct from CLI off
    const pressure = sched.getLastPressure();
    if (pressure && pressure.overloaded) {
      return ` | summary: paused (${pressure.reason ?? "system load"})`;
    }
    // File exists → "ok"; otherwise we're still gathering chunks.
    return existsSync(summaryOutputPath(this.session)) ? " | summary: ok" : " | summary: waiting";
  }

  // fromSignal: a menu-bar Pause/Resume arrives as SIGUSR1/SIGUSR2 and never
  // competes with the interactive `a` hotkey for stdin, so it must not be
  // blocked by the opencode guard — otherwise the menu bar flipped to
  // "Paused" while audio kept recording (opencodeBusy's terminal message is
  // also invisible in headless mode, where there is no one to read it).
  private async togglePause(fromSignal = false): Promise<void> {
    if (this.shuttingDown) return;
    if (!fromSignal && this.opencodeBusy()) return;

    if (this.paused) {
      this.captureProcess?.kill("SIGUSR2");
      this.pausedAccumMs += Date.now() - (this.pauseStartedAt ?? Date.now());
      this.pauseStartedAt = null;
      this.paused = false;
      this.session.status = "recording";
      process.stdout.write("\n");
      console.log(chalk.green("▶ Resumed"));
    } else {
      this.captureProcess?.kill("SIGUSR1");
      this.paused = true;
      this.pauseStartedAt = Date.now();
      this.session.status = "paused";
      process.stdout.write("\n");
      console.log(chalk.yellow("⏸ Paused"));
    }

    await writeAtomic(
      join(this.session.sessionDir, "session.json"),
      JSON.stringify(this.session, null, 2),
    );
  }

  private extendCap(): void {
    if (this.shuttingDown) return;
    // P3 (§7 row 2): --max-duration 0 means unlimited — the old fall-through
    // turned it into elapsed+15m (~15 min on a fresh session).
    if (this.opts.maxDurationMinutes === 0) {
      console.log(chalk.green("Cap is unlimited (--max-duration 0); nothing to extend"));
      return;
    }
    this.manualCapOverride = true;
    const EXTEND_MINUTES = 15;
    this.opts.maxDurationMinutes += EXTEND_MINUTES;
    console.log(chalk.green(`Cap extended +${EXTEND_MINUTES}m → now ${this.opts.maxDurationMinutes}m`));
  }

  private askQuestion(): void {
    if (this.shuttingDown || this.opencodeBusy()) return;
    this.opencodeRunning = true;
    this.stopStatus();
    process.stdout.write("\n");
    process.stdin.setRawMode(false);
    process.stdout.write(chalk.cyan("Question for opencode: "));

    askOpencode({
      stdin: process.stdin,
      stdout: process.stdout,
      isTTY: !!process.stdin.isTTY,
      setRawMode: (mode) => {
        if (process.stdin.isTTY) process.stdin.setRawMode(mode);
      },
      runQuestion: (q) => runOpencodeQuestion(this.config, this.outputFile, this.session.title, q),
      restartStatus: () => {
        this.opencodeRunning = false;
        this.startStatus();
      },
    });
  }

  private setupSignalHandlers(): void {
    this.sigintHandler = () => this.shutdown();
    this.sigtermHandler = () => this.shutdown();
    process.on("SIGINT", this.sigintHandler);
    process.on("SIGTERM", this.sigtermHandler);

    this.sigusr1Handler = () => {
      if (!this.paused) void this.togglePause(true).catch((err) => this.warn("pause toggle failed", err));
    };
    this.sigusr2Handler = () => {
      if (this.paused) void this.togglePause(true).catch((err) => this.warn("pause toggle failed", err));
    };
    process.on("SIGUSR1", this.sigusr1Handler);
    process.on("SIGUSR2", this.sigusr2Handler);

    // SIGWINCH is sent by the kernel on every terminal resize, so only the
    // headless (menu bar) path — which never resizes a TTY — wires it to
    // extendCap(). Interactive users extend the cap with the 'e' hotkey.
    if (this.opts.headless) {
      this.sigwinchHandler = () => this.extendCap();
      process.on("SIGWINCH", this.sigwinchHandler);
    }

    if (!this.opts.headless && process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      this.stdinDataHandler = (data: Buffer) => {
        const key = data.toString();
        if (key === "q" || key === "Q" || key === "й" || key === "Й") {
          void this.shutdown();
        } else if (key === "s" || key === "S" || key === "ы" || key === "Ы") {
          void this.stopAndFinalizeForeground();
        } else if (key === "n" || key === "N" || key === "т" || key === "Т") {
          void this.nextMeeting();
        } else if (key === "a" || key === "A" || key === "ф" || key === "Ф") {
          this.askQuestion();
        } else if (key === "p" || key === "P" || key === "з" || key === "З") {
          void this.togglePause();
        } else if (key === "e" || key === "E" || key === "у" || key === "У") {
          this.extendCap();
        }
      };
      process.stdin.on("data", this.stdinDataHandler);
    }

    this.startStatus();
  }
}

export interface RetitleMarker {
  title: string;
  newOutputDir: string;
}

// Pure: decides whether a pending retitle marker is a no-op (the new slug
// resolves to the folder we're already in) and, if not, the new outputFile
// path — same basename, new parent dir.
export function planRetitle(
  currentOutputFile: string,
  marker: RetitleMarker,
): { noop: boolean; newOutputFile: string } {
  const currentDir = dirname(currentOutputFile);
  if (marker.newOutputDir === currentDir) {
    return { noop: true, newOutputFile: currentOutputFile };
  }
  return { noop: false, newOutputFile: join(marker.newOutputDir, basename(currentOutputFile)) };
}

export interface AskMarker {
  id: string;
  question: string;
}

// Reads + validates ask-request.json. Returns null if missing, invalid JSON,
// or missing id/question fields. Does NOT delete the marker — the caller decides
// whether to proceed (opencodeRunning/shuttingDown guard) and deletes it only then.
export function readAskMarker(sessionDir: string): AskMarker | null {
  const markerPath = join(sessionDir, "ask-request.json");
  if (!existsSync(markerPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf-8")) as Partial<AskMarker>;
    if (!raw.id || !raw.question) {
      try { unlinkSync(markerPath); } catch {}
      return null;
    }
    return { id: raw.id, question: raw.question };
  } catch {
    try { unlinkSync(markerPath); } catch {}
    return null;
  }
}

export function formatLagStatus(
  lagChunks: number,
  chunkDurationSeconds: number,
  warnChunks: number,
  colorWarn: (s: string) => string = (s) => s,
): string {
  const lagSec = lagChunks * chunkDurationSeconds;
  if (lagChunks >= warnChunks) {
    return colorWarn(`lag ~${lagSec}s (queue backing up)`);
  }
  return lagSec > 0 ? `lag ~${lagSec}s` : "up to date";
}

export function formatClock(sec: number): string {
  // P3 (§7 row 3): fractional seconds (fractional caps, ms-precision elapsed)
  // printed raw ("07:7.4"); round to whole seconds first.
  const total = Math.round(sec);
  const m = String(Math.floor(total / 60)).padStart(2, "0");
  const s = String(total % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export interface AskOpencodeDeps {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  isTTY: boolean;
  setRawMode: (mode: boolean) => void;
  createInterface?: typeof createInterface;
  runQuestion: (question: string) => Promise<string>;
  // Clears the recorder's opencodeRunning guard and restarts the 5s status
  // ticker (startStatus is idempotent). Called by whichever of the two prompt
  // endings wins — see the close handler below.
  restartStatus: () => void;
}

// The `a` hotkey prompt flow, extracted for tests (P2-6,
// SPEC_SAFETY_NET_2026-10-31 §5.2). Ctrl-D/EOF on the readline interface
// emits "close" WITHOUT invoking the pending question callback — the old
// inline version left the opencode guard stuck on and the status ticker
// permanently stopped (checkAutoStop never ran again). The close handler
// resets both; the callback clears the running flag BEFORE rl.close() so the
// synchronous close emission from a submitted answer can't double-conclude.
export function askOpencode(deps: AskOpencodeDeps): void {
  let running = true;
  const conclude = () => {
    if (deps.isTTY) deps.setRawMode(true);
    deps.restartStatus();
  };

  const rl = (deps.createInterface ?? createInterface)({
    input: deps.stdin,
    output: deps.stdout,
  });
  rl.on("close", () => {
    if (!running) return;
    running = false;
    conclude();
  });
  rl.question("", async (question: string) => {
    running = false;
    rl.close();

    const q = question.trim();
    if (!q) {
      deps.stdout.write(chalk.gray("(cancelled)\n"));
      conclude();
      return;
    }

    deps.stdout.write(chalk.gray("Waiting for opencode (up to 60s)...\n"));
    if (deps.isTTY) deps.setRawMode(true);

    try {
      const result = await deps.runQuestion(q);
      deps.stdout.write(`\n${chalk.bold("--- Answer ---")}\n${result}\n${chalk.bold("--- End answer ---\n")}\n`);
    } catch (err) {
      deps.stdout.write(`${chalk.red(`Question failed: ${formatError(err)}`)}\n`);
    } finally {
      conclude();
    }
  });
}

function formatError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.length <= 200) return msg;
  return msg.slice(0, 200).trim() + "...";
}
