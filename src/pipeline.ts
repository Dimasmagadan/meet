import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type { Session, Config } from "./types.js";
import { writeSession, loadConfig, createWarnOnce } from "./storage.js";
import { transcribeChunk, parseChunkFilename } from "./transcriber.js";
import { analyzeWavFileWithSamples } from "./audio-metrics.js";
import { CaptureHealthMonitor, type HealthWarning, type CaptureHealthConfig } from "./capture-health.js";
import { appendEntryRecord } from "./entries-store.js";
import { chunkToTimestamp } from "./assembler.js";
import { createLiveSpeakerLabeler, runEmbedder, type LiveSpeakerLabeler } from "./live-speakers.js";

type TranscribeCallback = (source: "mic" | "sys", index: number, text: string, speaker?: string) => void;
type FailureCallback = (source: "mic" | "sys", index: number, error: string) => void;
export type DrainProgress = { done: number; total: number };
export type DrainProgressCallback = (progress: DrainProgress) => void;
export type BeforeChunkCallback = () => Promise<void>;
export type HealthWarningCallback = (warning: HealthWarning) => void;

export class Pipeline {
  private session: Session;
  private watcher: FSWatcher | null = null;
  private queue: Array<{ source: "mic" | "sys"; index: number; wav: string }> = [];
  private processing = false;
  private results = new Map<string, string>();
  private onTranscribed: TranscribeCallback | null = null;
  private onFailure: FailureCallback | null = null;
  private onHealthWarning: HealthWarningCallback | null = null;
  private stopped = false;
  private drainMode = false;
  private drainProgressCb: DrainProgressCallback | null = null;
  private drainBeforeChunk: BeforeChunkCallback | null = null;
  private completedDuringDrain = 0;
  private drainTotal = 0;
  private healthMonitor: CaptureHealthMonitor | null = null;
  private healthCheckCounter = 0;
  private warn = createWarnOnce();
  private queueDrained: (() => void) | null = null;
  // The chunk currently being transcribed has already left `queue` (shifted
  // in processNext) but isn't yet in processedChunks (only pushed once the
  // transcribe call resolves). Without tracking it, stop()'s rescan() sees
  // neither "in queue" nor "done" and re-enqueues the same chunk for a
  // second transcription. isProcessed() treats this key as claimed too.
  private inFlightKey: string | null = null;
  // undefined = not attempted yet; null = disabled (config gates failed).
  private liveLabeler: LiveSpeakerLabeler | null | undefined = undefined;
  // Resolved once by processNext() the first time it observes `stopped &&
  // !drainMode` after the currently in-flight item (if any) finishes writing
  // its state — lets close() await that write instead of returning while a
  // transcribe-and-persist is still running in the background.
  private stopResolvers: Array<() => void> = [];

  constructor(session: Session) {
    this.session = session;
  }

  setTranscribeCallback(cb: TranscribeCallback) {
    this.onTranscribed = cb;
  }

  setFailureCallback(cb: FailureCallback) {
    this.onFailure = cb;
  }

  setHealthWarningCallback(cb: HealthWarningCallback) {
    this.onHealthWarning = cb;
  }

  initHealthMonitor(config: Config) {
    const healthConfig: CaptureHealthConfig = {
      micRmsThresholdDb: config.micRmsThresholdDb,
      sysRmsThresholdDb: config.sysRmsThresholdDb,
      mode: this.session.mode,
      chunkDurationSeconds: this.session.chunkDurationSeconds,
      silentConsecutiveThreshold: 3,
      micMissingChunkThreshold: 2,
      sysMissingMinutes: 5,
    };
    this.healthMonitor = new CaptureHealthMonitor(healthConfig);
  }

  getResults(): Map<string, string> {
    return this.results;
  }

  start() {
    // P3 (§7 row 19): rescan is async — the bare fire-and-forget turned a
    // readdir rejection (vanished/permission-denied session dir) into an
    // unhandled rejection that crashed the recorder.
    void this.rescan().catch((err) => {
      console.error(`[meet] transcript rescan failed: ${err instanceof Error ? err.message : String(err)}`);
    });

    // chokidar v4 dropped glob watch paths — the very support that pulled in
    // braces (CVE-2026-93687). Watch the session dir itself and filter:
    // only finalized *.wav chunks, never the *.wav.tmp handoff files.
    const watchDir = this.session.sessionDir;
    this.watcher = watch(watchDir, {
      ignored: (p: string) => p !== watchDir && (!p.endsWith(".wav") || p.endsWith(".wav.tmp")),
      persistent: true,
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 500,
        pollInterval: 100,
      },
    });

    this.watcher.on("add", (filePath) => {
      const filename = filePath.split("/").pop()!;
      const parsed = parseChunkFilename(filename);
      if (!parsed) return;
      this.enqueue(parsed.source, parsed.index, filename);
    });

    // P3 (§7 row 19): chokidar surfaces fs errors (vanished dir, permissions)
    // on "error" — without a listener Node re-throws and kills the recorder.
    this.watcher.on("error", (err) => {
      console.error(`[meet] transcript watcher error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  async stop(onProgress?: DrainProgressCallback, beforeChunk?: BeforeChunkCallback) {
    this.stopped = true;
    this.drainMode = true;
    this.drainProgressCb = onProgress ?? null;
    this.drainBeforeChunk = beforeChunk ?? null;
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    await this.rescan();
    await this.drainQueue();
  }

  // Close without draining the rest of the queue — for the 'n'/'q' paths where
  // a detached finalizer takes over and will rescan unprocessed chunks itself.
  // Still waits for whatever chunk is already mid-transcription: without this,
  // that write to session.json/entries.jsonl could still be in flight when the
  // finalizer (a separate process, separate in-memory Session) starts reading
  // and mutating the same files, corrupting or duplicating state.
  async close(): Promise<void> {
    this.stopped = true;
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    if (this.processing) {
      await new Promise<void>((resolve) => { this.stopResolvers.push(resolve); });
    }
  }

  private async rescan() {
    if (!existsSync(this.session.sessionDir)) return;
    const files = await readdir(this.session.sessionDir);
    for (const f of files) {
      const parsed = parseChunkFilename(f);
      if (!parsed) continue;
      const key = `${parsed.source}-${String(parsed.index).padStart(3, "0")}`;
      if (this.isProcessed(key)) continue;
      this.enqueue(parsed.source, parsed.index, f);
    }
  }

  private isProcessed(key: string): boolean {
    if (key === this.inFlightKey) return true;
    return this.session.processedChunks.some(
      (c) => `${c.source}-${String(c.index).padStart(3, "0")}` === key && c.status === "done"
    );
  }

  private enqueue(source: "mic" | "sys", index: number, wav: string) {
    const key = `${source}-${String(index).padStart(3, "0")}`;
    if (this.isProcessed(key)) return;
    if (this.queue.some((q) => q.source === source && q.index === index)) return;
    this.queue.push({ source, index, wav });
    this.queue.sort((a, b) => {
      if (a.index !== b.index) return a.index - b.index;
      return a.source === "mic" ? -1 : 1;
    });
    if (!this.drainMode) {
      this.processNext();
    }
  }

  // Resolves close()'s waiters. Called both when processNext observes the stop
  // before dequeueing AND when an in-flight item finishes with an empty queue
  // (that tail has no further processNext call to trip the entry guard, so
  // without this close() would hang forever on an idle queue).
  private drainStopWaiters(): void {
    if (this.stopResolvers.length > 0) {
      const resolvers = this.stopResolvers;
      this.stopResolvers = [];
      resolvers.forEach((r) => r());
    }
  }

  private async processNext() {
    // close() halts dequeueing once the item that was already in flight (if
    // any) finishes — everything still in `queue` is left for the finalizer's
    // own Pipeline instance to rescan and pick up from disk.
    if (this.stopped && !this.drainMode) {
      this.drainStopWaiters();
      return;
    }
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;

    const trackProgress = this.drainMode ? this.drainProgressCb : null;
    const beforeChunk = this.drainMode ? this.drainBeforeChunk : null;

    const item = this.queue.shift()!;
    const wavPath = join(this.session.sessionDir, item.wav);
    this.inFlightKey = `${item.source}-${String(item.index).padStart(3, "0")}`;

    if (!existsSync(wavPath)) {
      this.inFlightKey = null;
      this.processing = false;
      if (trackProgress) {
        this.drainTotal--;
        trackProgress({ done: this.completedDuringDrain, total: this.drainTotal });
      }
      if (this.stopped && !this.drainMode) {
        this.drainStopWaiters();
      }
      if (this.queue.length > 0) {
        this.processNext();
      } else {
        this.queueDrained?.();
      }
      return;
    }

    try {
      await beforeChunk?.();

      const config = loadConfig();

      if (this.healthMonitor) {
        const analysis = await analyzeWavFileWithSamples(wavPath);
        // P2-2: an unreadable WAV must not enter the health monitor as
        // fabricated silence; the transcription below surfaces a real error
        // if the file is genuinely broken.
        if (analysis.ok) {
          const warning = this.healthMonitor.recordChunk(item.source, item.index, analysis.metrics, analysis.samples);
          if (warning && this.onHealthWarning) {
            this.onHealthWarning(warning);
          }

          this.healthCheckCounter++;
          if (this.healthCheckCounter % 4 === 0) {
            const micWarning = this.healthMonitor.checkMicMissing();
            if (micWarning && this.onHealthWarning) {
              this.onHealthWarning(micWarning);
            }
          }
        }
      }

      const result = await transcribeChunk(wavPath, config, item.index, item.source, {
        pass: "live",
        attendees: this.session.attendees,
      });

      // Live speaker identification (best-effort): only meaningful-speech
      // chunks are worth an embed pass; drain mode skips it so Ctrl-C
      // finalization stays fast — the finalize diarization pass relabels
      // everything authoritatively anyway.
      let liveSpeaker: string | undefined;
      if (!this.drainMode && result.text.trim()) {
        if (this.liveLabeler === undefined) this.liveLabeler = createLiveSpeakerLabeler(config);
        // Full mode identifies the sys channel live (mic is always "Me");
        // mic-only mode splits mic chunks via the enrolled self voiceprint.
        const wantsIdentification = this.session.mode === "mic" ? item.source === "mic" : item.source === "sys";
        if (this.liveLabeler && wantsIdentification) {
          try {
            const embedding = await runEmbedder(config, wavPath);
            const id = this.liveLabeler.identify(item.source, embedding);
            if (id) liveSpeaker = id.speaker;
          } catch (err) {
            this.warn("live speaker identification failed", err);
          }
        }
      }

      const key = `${result.source}-${String(result.chunkIndex).padStart(3, "0")}`;
      this.results.set(key, result.text);

      this.session.processedChunks.push({
        source: item.source,
        index: item.index,
        wav: item.wav,
        status: "done",
        ...(liveSpeaker ? { speaker: liveSpeaker } : {}),
      });

      if (this.onTranscribed) {
        this.onTranscribed(item.source, item.index, result.text, liveSpeaker);
      }

      // Append to entries.jsonl for reliable recovery. Use chunk-relative time
      // (not transcription wall-clock time) so it matches transcript.md timestamps.
      const timestamp = chunkToTimestamp(result.chunkIndex, this.session.chunkDurationSeconds, this.session.startedAt);
      if (result.metrics) {
        await appendEntryRecord(this.session.sessionDir, {
          source: result.source,
          index: result.chunkIndex,
          timestamp,
          text: result.text,
          rmsDb: result.metrics.rmsDb,
          ...(liveSpeaker ? { speaker: liveSpeaker } : {}),
        }).catch((err) => {
          this.warn("entries.jsonl append failed", err);
          this.session.lastError = `entries.jsonl append failed: ${err instanceof Error ? err.message : String(err)}`;
        });
      }

      await writeSession(this.session).catch((err) => this.warn("session.json write failed", err));
    } catch (err) {
      this.session.processedChunks.push({
        source: item.source,
        index: item.index,
        wav: item.wav,
        status: "failed",
      });
      this.session.lastError = String(err);
      await writeSession(this.session).catch((err) => this.warn("session.json write failed", err));

      if (this.onFailure) {
        this.onFailure(item.source, item.index, String(err));
      }
    }

    if (trackProgress) {
      this.completedDuringDrain++;
      trackProgress({ done: this.completedDuringDrain, total: this.drainTotal });
    }

    this.inFlightKey = null;
    this.processing = false;
    if (this.stopped && !this.drainMode) {
      this.drainStopWaiters();
    }
    if (this.queue.length > 0) {
      this.processNext();
    } else {
      this.queueDrained?.();
    }
  }

  async drainQueue(): Promise<void> {
    this.completedDuringDrain = this.session.processedChunks.filter((c) => c.status === "done").length;
    this.drainTotal = this.completedDuringDrain + this.queue.length;
    this.drainProgressCb?.({ done: this.completedDuringDrain, total: this.drainTotal });

    if (!this.processing && this.queue.length === 0) return;

    await new Promise<void>((resolve) => {
      this.queueDrained = resolve;
      if (!this.processing && this.queue.length > 0) {
        this.processNext();
      }
    });
    this.queueDrained = null;
  }

  getStats() {
    const micDone = this.session.processedChunks.filter((c) => c.source === "mic" && c.status === "done").length;
    const sysDone = this.session.processedChunks.filter((c) => c.source === "sys" && c.status === "done").length;
    const totalDone = micDone + sysDone;
    return { micDone, sysDone, totalDone, queueLength: this.queue.length };
  }

  getSession(): Session {
    return this.session;
  }
}
