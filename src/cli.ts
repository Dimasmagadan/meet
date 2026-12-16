import { Command, CommanderError, InvalidArgumentError } from "commander";
import chalk from "chalk";
import { loadConfig, getOutputDir, reserveOutputDir, getCaptureBinPath, resolveAnalysisBin, findRecordingStates, expandPath, writeAtomic, getSessionsDir, resolveWhisperBin, resolveModelPath, readSession, updateConfigFile, spawnBackgroundFinalizer } from "./storage.js";
import { listModelFiles, resolveModelInput, contractHome, ModelNotFoundError } from "./model-select.js";
import { Recorder } from "./recorder.js";
import { makeHeader } from "./assembler.js";
import { finalizeSession } from "./finalize.js";
import { showStatus } from "./status.js";
import { isActiveRecording, readActiveRecordingLock, acquireActiveRecordingLock, clearActiveRecordingLock, acquireGlobalFinalPassLock, releaseGlobalFinalPassLock, acquireRegistryLock, releaseRegistryLock } from "./locks.js";
import { chunkFileRegex } from "./regex-utils.js";
import { transcribeImport, type ImportOptions } from "./import.js";
import { renameSpeaker } from "./speaker-rename.js";
import { runSpeakersSuggest } from "./speakers-suggest.js";
import { runSpeakersIdentify, runSpeakersReview, nameRegistrySpeaker, mergeRegistrySpeakers, DEFAULT_DUP_THRESHOLD } from "./speakers-identify.js";
import { loadRegistry, saveRegistry, forgetSpeaker, registerSpeaker, matchesLogPath } from "./speaker-registry.js";
import { concatMicChunks, cleanupMicConcat, runDiarizer } from "./diarization.js";
import { detectGitContext, linkRepoToMeeting } from "./git-context.js";
import { detectWhisperCompute } from "./compute-device.js";
import { isTaskpolicyAvailable } from "./process-priority.js";
import { spawn, execSync, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { nanoid } from "nanoid";
import type { Session, Config } from "./types.js";
import { analyzeWavFileWithSamples, isBelowSpeechThreshold } from "./audio-metrics.js";
import { generateDashboard } from "./dashboard.js";
import { getTriggers } from "./triggers.js";
import { sendMacNotification, type AttentionAlert } from "./attention.js";
import { writeTagsState, readTagsState, readTags, appendTagToFile, hasTagCaseInsensitive } from "./tags.js";
import { VERSION } from "./version.js";

// P2-7 (SPEC_SAFETY_NET_2026-10-31 §5.3): one-line error mapping for the
// async action chain (see main.ts). CommanderError is re-thrown — its exit
// codes (--help = 0, usage errors) are commander's contract.
export function handleActionError(err: unknown): void {
  if (err instanceof CommanderError) throw err;
  const msg = err instanceof Error ? err.message : String(err);
  console.error(chalk.red(msg));
  process.exitCode = 1;
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("meet")
    .description("Local meeting transcription tool")
    .version(VERSION);

  program
    .command("start")
    .description("Start a foreground recording session")
    .argument("[title]", "Meeting title (default: \"meeting\")")
    .option("--mic", "Mic-only mode (no system audio)")
    .option("--silence <seconds>", "Silence timeout for audio capture (0 = disabled)", parseNonNegativeInteger, 0)
    .option("--max-duration <minutes>", "Auto-stop after N minutes (0 = disabled)", parseNonNegativeInteger)
    .option("--calendar-hard-cap <minutes>", "Internal calendar launcher ceiling for adaptive cap extension", parsePositiveInteger)
    .option("--text-timeout <minutes>", "Auto-stop after N processed minutes without transcript (0 = disabled)", parseNonNegativeInteger)
    .option("--voice-processing", "Enable VoiceProcessing IO echo cancellation (default: off — conflicts with the call app's own AEC/AGC on the same mic and can drop your volume for other participants; verify before relying on it)")
    .option("--headless", "Run without terminal interaction (for menu bar app / automation)")
    .option("--no-summary", "Disable live extractive summary during recording")
    .option("--repo <path>", "Attach git repo context from <path> (default: current working directory)")
    .option("--attendees <names>", "Attendee names, one occurrence per name (calendar auto-start); a single occurrence may be a comma-separated list", collectAttendees)
    .action(async (title: string | undefined, opts: { mic?: boolean; silence?: number; maxDuration?: number; calendarHardCap?: number; textTimeout?: number; voiceProcessing?: boolean; headless?: boolean; summary?: boolean; repo?: string; attendees?: string[] }) => {
      const mode = opts.mic ? "mic" as const : "full" as const;
      await startSessionLoop(title ?? "meeting", mode, opts.silence ?? 0, opts.maxDuration, opts.textTimeout, opts.voiceProcessing, opts.headless, opts.summary, opts.repo, opts.attendees, opts.calendarHardCap);
    });

  program
    .command("setup")
    .description("Check dependencies and configuration (read-only; use --enhanced to also install optional ~1GB diarization/Parakeet models)")
    .option("--enhanced", "Also download the optional diarization + Parakeet CoreML models (~1 GB, one-time)")
    .action(async (opts: { enhanced?: boolean }) => {
      await runSetup({ enhanced: opts.enhanced ?? false });
    });

  program
    .command("doctor")
    .description("Run a short capture health check")
    .argument("[target]", "mic or full", "mic")
    .action(async (target: string) => {
      if (target !== "mic" && target !== "full") throw new InvalidArgumentError("target must be mic or full");
      const mode = target;
      await runDoctor(mode);
    });

  program
    .command("list")
    .description("List past meetings")
    .action(async () => {
      await listMeetings();
    });

  program
    .command("finalize")
    .description("Finalize a stopped recording or retry an interrupted final pass")
    .argument("<sessionDir>", "Stopped recording or preserved session with audio to retry")
    .option("--background", "Run finalization in background")
    .action(async (sessionDir: string, opts: { background?: boolean }) => {
      if (opts.background) {
        // P2-7: validate before spawning — the detached child's stderr is
        // discarded (stdio: "ignore"), so a bad sessionDir used to print
        // "Background finalizer started (pid N)" and exit 0 with the error
        // going nowhere.
        const target = expandPath(sessionDir);
        const session = await readSession(target);
        if (!session) {
          console.log(chalk.red(`No session found: ${target}`));
          process.exitCode = 1;
          return;
        }
        const pid = spawnBackgroundFinalizer(sessionDir);
        if (pid === undefined) {
          console.log(chalk.red("Background finalizer failed to start (node binary or entry point missing) — run in the foreground to finalize"));
          process.exitCode = 1;
        } else {
          console.log(chalk.green(`Background finalizer started (pid ${pid})`));
          console.log(chalk.gray(`Progress: meet status`));
        }
      } else {
        await runForegroundFinalize(sessionDir);
      }
    });

  program
    .command("tag")
    .description("Set a recording session's full tag selection (replaces the previous selection)")
    .argument("<sessionDir>", "Session directory path")
    .argument("[tags...]", "Complete set of currently selected tags (empty clears the selection)")
    .action(async (sessionDir: string, tags: string[]) => {
      await writeTagsState(sessionDir, tags);
      const known = readTags();
      for (const tag of tags) {
        if (!hasTagCaseInsensitive(known, tag)) {
          await appendTagToFile(tag);
          known.push(tag);
        }
      }
    });

  program
    .command("tags")
    .description("List tags defined in tags.md")
    .option("--session <sessionDir>", "List the current tag selection for this session instead")
    .action((opts: { session?: string }) => {
      const tags = opts.session ? readTagsState(opts.session) : readTags();
      for (const tag of tags) {
        console.log(tag);
      }
    });

  program
    .command("rename")
    .description("Rename a diarized speaker label in a finalized meeting")
    .argument("<meetingDir>", "Meeting output directory path")
    .argument("<speakerId>", 'Speaker id, e.g. "Speaker 1"')
    .argument("<newName>", "New display name")
    .action(async (meetingDir: string, speakerId: string, newName: string) => {
      await runRename(meetingDir, speakerId, newName);
    });

  program
    .command("retitle")
    .description("Rename an in-progress recording's title (moves its output folder in place)")
    .argument("<sessionDir>", "Session directory path")
    .argument("<newTitle>", "New meeting title")
    .action(async (sessionDir: string, newTitle: string) => {
      await runRetitle(sessionDir, newTitle);
    });

  program
    .command("ask")
    .description("Ask a question about a live recording's transcript (notch panel Ask AI mode)")
    .argument("<sessionDir>", "Session directory path")
    .argument("<question>", "Question text")
    .action(async (sessionDir: string, question: string) => {
      await runAsk(sessionDir, question);
    });

  program
    .command("link")
    .description("Attach or replace git repo context in a finalized meeting's meta.md")
    .argument("<meetingDir>", "Meeting output directory path")
    .argument("<repoPath>", "Path inside the git repo to attach (re-detects from here)")
    .action(async (meetingDir: string, repoPath: string) => {
      await runLink(meetingDir, repoPath);
    });

  const speakers = program.command("speakers").description("Manage the cross-session speaker registry");
  speakers
    .command("list")
    .description("List registry entries and recent borderline matches")
    .action(async () => {
      await runSpeakersList();
    });
  speakers
    .command("forget")
    .description("Drop a registry speaker so its voice re-registers fresh")
    .argument("<globalId>", "Registry speaker id (from `meet speakers list`)")
    .action(async (globalId: string) => {
      await runSpeakersForget(globalId);
    });
  speakers
    .command("suggest")
    .description("Suggest speaker-name assignments from calendar attendees + registry matches")
    .argument("<meetingDir>", "Meeting output directory path")
    .action(async (meetingDir: string) => {
      await runSpeakersSuggestCommand(meetingDir);
    });
  speakers
    .command("enroll-self")
    .description("Record and enroll your own voice for microphone diarization")
    .option("--seconds <n>", "Recording length in seconds", parsePositiveInteger, 20)
    .action(async (opts: { seconds?: number }) => {
      await runSpeakersEnrollSelf(opts.seconds ?? 20);
    });

  speakers
    .command("identify")
    .description("Review unnamed registry speakers: talk time, utterances across meetings, duplicate candidates")
    .argument("[globalId]", "Registry speaker id — print its full card (default: overview of all unnamed)")
    .option("--full", "Print every utterance instead of a spread sample")
    .option("--dup-threshold <n>", "Cosine above which two voices are flagged as possible duplicates", parseNonNegativeNumber, DEFAULT_DUP_THRESHOLD)
    .action(async (globalId: string | undefined, opts: { full?: boolean; dupThreshold: number }) => {
      runSpeakersIdentifyCommand(globalId, opts);
    });

  speakers
    .command("review")
    .description("Interactive naming: per unnamed voice show its newest meetings + utterances, then type a name, skip, or expand")
    .argument("[globalId]", "Review just this registry speaker id (default: walk all unnamed by talk time)")
    .action(async (globalId: string | undefined) => {
      await runSpeakersReviewCommand(globalId);
    });

  speakers
    .command("name")
    .description("Name a registry speaker and backfill the name across all past meetings that heard this voice")
    .argument("<globalId>", "Registry speaker id (from `meet speakers identify`)")
    .argument("<newName>", "Display name for the voice")
    .option("--no-backfill", "Only write the registry name, leave past meeting transcripts untouched")
    .action(async (globalId: string, newName: string, opts: { backfill: boolean }) => {
      await runSpeakersName(globalId, newName, opts);
    });

  speakers
    .command("merge")
    .description("Merge a duplicate registry voice into another (voiceprints united, past meetings re-pointed)")
    .argument("<keepId>", "Registry speaker id to keep")
    .argument("<dropId>", "Registry speaker id to merge away")
    .action(async (keepId: string, dropId: string) => {
      await runSpeakersMerge(keepId, dropId);
    });

  program
    .command("status")
    .description("Show active recording and finalization jobs")
    .action(() => {
      showStatus();
    });

  program
    .command("transcribe")
    .description("Transcribe audio or video files")
    .argument("<files...>", "Audio/video files to transcribe")
    .option("--title <title>", "Meeting title (single file only)")
    .option("--model <model>", "Model: small or medium", "medium")
    .option("--index", "Generate index.md via opencode (sends the full transcript to your configured opencode provider, which may be remote)")
    .option("--date <date>", "Recording date (YYYY-MM-DD)")
    .action(async (files: string[], opts: { title?: string; model?: string; index?: boolean; date?: string }) => {
      const importOpts: ImportOptions = {
        title: opts.title,
        model: parseModel(opts.model ?? "medium"),
        index: opts.index === true,
        date: opts.date,
      };
      await transcribeImport(files, importOpts);
    });

  program
    .command("dashboard")
    .description("Generate HTML dashboard with meeting stats")
    .option("--output <path>", "Output file path", "~/Meetings/dashboard.html")
    .action(async (opts: { output?: string }) => {
      await generateDashboard(opts.output);
    });

  program
    .command("bin-path")
    .description("Print resolved runner paths as JSON (node + meet main) — used by the menu bar app")
    .action(() => {
      console.log(JSON.stringify(resolveRunnerPaths(loadConfig())));
    });

  program
    .command("model")
    .description("List whisper models, or hot-swap the live model (applies from the next chunk; use --final for the finalization model)")
    .argument("[model]", "Alias (small/medium/turbo/large/tiny), file name, or path")
    .option("--final", "Set the final-pass model instead of the live model")
    .action(async (model: string | undefined, opts: { final?: boolean }) => {
      await runModelCommand(model, opts.final ?? false);
    });

  return program;
}

async function runModelCommand(model: string | undefined, isFinal: boolean): Promise<void> {
  const files = listModelFiles();
  const config = loadConfig();
  if (!model) {
    const live = expandPath(config.liveModelPath || config.modelPath);
    const final = expandPath(config.finalModelPath || config.modelPath);
    for (const f of files) {
      const marks = [f.path === live ? "live" : null, f.path === final ? "final" : null].filter(Boolean).join(", ");
      console.log(`${f.alias.padEnd(8)} ${f.name.padEnd(34)} ${String(f.sizeMb).padStart(5)}M${marks ? `  [${marks}]` : ""}`);
    }
    return;
  }
  let resolved: string;
  try {
    resolved = resolveModelInput(model, files);
  } catch (err) {
    if (err instanceof ModelNotFoundError) {
      console.log(chalk.red(err.message));
      process.exitCode = 1;
      return;
    }
    throw err;
  }
  const slot = isFinal ? "finalModelPath" : "liveModelPath";
  await updateConfigFile({ [slot]: contractHome(resolved) });
  console.log(`${isFinal ? "Final" : "Live"} model → ${chalk.bold(resolved)}`);
  console.log(chalk.gray(isFinal
    ? "Applies to the next finalization (a pass already running keeps its model)."
    : "Applies from the next transcribed chunk — safe to change mid-recording."));
}

async function startSessionLoop(initialTitle: string, mode: "full" | "mic", silenceTimeout: number = 0, maxDurationMinutes?: number, noTextTimeoutMinutes?: number, voiceProcessing?: boolean, headless?: boolean, summary?: boolean, repoOverride?: string, attendeesOverride?: string[], calendarHardCapMinutes?: number) {
  let title = initialTitle;

  while (true) {
    const result = await startSession(title, mode, silenceTimeout, maxDurationMinutes, noTextTimeoutMinutes, voiceProcessing, headless, summary, repoOverride, attendeesOverride, calendarHardCapMinutes);
    calendarHardCapMinutes = undefined;
    if (!result.startNextMeeting) {
      break;
    }
    title = "meeting";
    console.log(chalk.cyan("\nStarting next meeting...\n"));
  }
}

async function startSession(title: string, mode: "full" | "mic", silenceTimeout: number = 0, maxDurationMinutes?: number, noTextTimeoutMinutes?: number, voiceProcessing?: boolean, headless?: boolean, summary?: boolean, repoOverride?: string, attendeesOverride?: string[], calendarHardCapMinutes?: number): Promise<{ startNextMeeting: boolean }> {
  validateCalendarHardCap(maxDurationMinutes, calendarHardCapMinutes);
  const summaryEnabled = summary === false ? false : true;
  const config = loadConfig({ ...(summaryEnabled ? {} : { summaryEnabled: false }) });

  const recordingStates = findRecordingStates();
  const orphaned = recordingStates.filter((state) => state.kind === "orphan");
  if (orphaned.length > 0) {
    console.log(chalk.red("An orphaned audio capture is still running; refusing to start another recording."));
    for (const state of orphaned) console.log(chalk.gray(`  PID ${state.capturePid}: ${state.session.sessionDir}`));
    process.exitCode = 1;
    return { startNextMeeting: false };
  }
  const stale = recordingStates.filter((state) => state.kind === "stale").map((state) => state.session.sessionDir);
  if (stale.length > 0) {
    console.log(chalk.yellow("Warning: stale sessions found:"));
    for (const s of stale) {
      console.log(chalk.yellow(`  ${s}`));
    }
    console.log(chalk.yellow("  Run manually: meet finalize <sessionDir>"));
    console.log();
  }

  const setupErrors = checkSetup(config, mode);
  if (setupErrors.length > 0) {
    for (const e of setupErrors) {
      console.log(chalk.red(e));
    }
    process.exitCode = 1;
    return { startNextMeeting: false };
  }

  if (isActiveRecording()) {
    const lock = readActiveRecordingLock();
    console.log(chalk.red("Another recording is already active."));
    if (lock) {
      console.log(chalk.gray(`  Title: ${lock.title}`));
      console.log(chalk.gray(`  PID: ${lock.pid}`));
      console.log(chalk.gray(`  Session: ${lock.sessionDir}`));
    }
    process.exitCode = 1;
    return { startNextMeeting: false };
  }

  const id = nanoid(8);
  const sessionsDir = getSessionsDir();
  const sessionDir = join(sessionsDir, `meet-${id}`);
  await mkdir(sessionDir, { recursive: true });

  const startedAt = new Date();
  const meetingDir = await reserveOutputDir(config, title, startedAt);
  const outputFile = join(meetingDir, "transcript.md");

  const header = makeHeader(title, startedAt.toISOString());
  await writeFile(outputFile, header, "utf-8");

  // Local-only git context: --repo <path> overrides cwd. Fail-open silently for
  // the default cwd (recording is never gated), but warn when an explicit --repo
  // doesn't resolve to a repo so typos aren't swallowed. Detached HEAD keeps
  // headSha, drops branch.
  const repoCwd = expandPath(repoOverride ?? process.cwd());
  const gitContext = detectGitContext(repoCwd);
  if (repoOverride && !gitContext) {
    console.log(chalk.yellow(`--repo: not a git repository: ${repoOverride}`));
  }

  // P3 (§7 row 18): attendees flow as an array end-to-end (session.json →
  // vocabulary extraTerms → speakers.json) — the old join-to-`--attendees`
  // then split-on-comma round trip corrupted "Doe, John".
  const attendees = resolveAttendees(attendeesOverride);

  const session: Session = {
    id,
    title,
    mode,
    startedAt: startedAt.toISOString(),
    chunkDurationSeconds: config.chunkDurationSeconds,
    sessionDir,
    outputFile,
    capturePid: null,
    status: "recording",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: false,
    tags: [],
    gitContext,
    attendees,
  };

  // Authoritative acquire: the isActiveRecording() check above is only a fast
  // UX bail — two concurrent `meet start` calls could both pass it. This
  // exclusive-create is what actually prevents both from spawning capture.
  if (!acquireActiveRecordingLock(session)) {
    const lock = readActiveRecordingLock();
    console.log(chalk.red("Another recording is already active."));
    if (lock) {
      console.log(chalk.gray(`  Title: ${lock.title}`));
      console.log(chalk.gray(`  PID: ${lock.pid}`));
      console.log(chalk.gray(`  Session: ${lock.sessionDir}`));
    }
    // These paths were reserved by this process and are still header-only.
    await rm(sessionDir, { recursive: true, force: true });
    await rm(meetingDir, { recursive: true, force: true });
    process.exitCode = 1;
    return { startNextMeeting: false };
  }

  await writeAtomic(join(sessionDir, "session.json"), JSON.stringify(session, null, 2));

  if (gitContext) {
    const where = gitContext.branch ?? "detached";
    console.log(chalk.gray(`Repo: ${gitContext.repoName} @ ${gitContext.headSha} (${where})`));
  }

  console.log(
    chalk.gray("Press ") +
      chalk.bold("q") +
      chalk.gray(" to quit (bg all), ") +
      chalk.bold("s") +
      chalk.gray(" to stop (drain live inline), ") +
      chalk.bold("n") +
      chalk.gray(" to next meeting, ") +
      chalk.bold("p") +
      chalk.gray(" to pause, ") +
      chalk.bold("e") +
      chalk.gray(" to +15m, ") +
      chalk.bold("a") +
      chalk.gray(" to ask opencode\n"),
  );

  const recorder = new Recorder(session, config, {
    silenceTimeout,
    maxDurationMinutes: maxDurationMinutes ?? config.maxDurationMinutes,
    calendarHardCapMinutes,
    noTextTimeoutMinutes: noTextTimeoutMinutes ?? config.noTextTimeoutMinutes,
    voiceProcessing: voiceProcessing ?? config.micVoiceProcessing,
    headless: headless ?? false,
  });

  return await recorder.run();
}

export function validateCalendarHardCap(maxDurationMinutes?: number, calendarHardCapMinutes?: number): void {
  if (calendarHardCapMinutes === undefined) return;
  if (!Number.isSafeInteger(calendarHardCapMinutes) || calendarHardCapMinutes <= 0 ||
      !Number.isSafeInteger(maxDurationMinutes) || maxDurationMinutes === undefined || maxDurationMinutes <= 0 ||
      calendarHardCapMinutes <= maxDurationMinutes) {
    throw new InvalidArgumentError("--calendar-hard-cap requires a positive --max-duration smaller than the hard cap");
  }
}

function parseInteger(value: string, label: string, allowZero: boolean): number {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) throw new InvalidArgumentError(`${label} must be a ${allowZero ? "non-negative" : "positive"} integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || (!allowZero && parsed === 0)) throw new InvalidArgumentError(`${label} must be a ${allowZero ? "non-negative" : "positive"} safe integer`);
  return parsed;
}

// P3 (§7 row 18): --attendees is repeatable (one occurrence per name, how the
// menu bar's calendar auto-start spawns `meet start`); a SINGLE occurrence is
// also comma-split for the legacy manual form. Multiple occurrences are the
// authoritative array — "Doe, John" survives whole.
export function resolveAttendees(occurrences: string[] | undefined): string[] | undefined {
  if (occurrences === undefined) return undefined;
  if (occurrences.length === 1) {
    return occurrences[0].split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return occurrences.map((s) => s.trim()).filter((s) => s.length > 0);
}

function collectAttendees(value: string, previous?: string[]): string[] {
  return [...(previous ?? []), value];
}

export function parseNonNegativeInteger(value: string): number {
  return parseInteger(value, "value", true);
}

export function parsePositiveInteger(value: string): number {
  return parseInteger(value, "value", false);
}

function parseNonNegativeNumber(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidArgumentError("value must be a non-negative number");
  return parsed;
}

function parseModel(value: string): "small" | "medium" {
  if (value === "small" || value === "medium") return value;
  throw new InvalidArgumentError("model must be small or medium");
}

function checkSetup(config: Config, mode: string): string[] {
  const errors: string[] = [];

  const whisperPath = resolveWhisperBin(config);
  if (!existsSync(whisperPath)) {
    errors.push("whisper-cli not found. Install: brew install whisper-cpp");
  }

  const liveModelPath = resolveModelPath(config, "live");
  if (!existsSync(liveModelPath)) {
    errors.push(`Live model not found: ${liveModelPath}. Run: meet setup or scripts/setup.sh`);
  }

  if (config.finalRetranscribe) {
    const finalModelPath = resolveModelPath(config, "final");
    if (!existsSync(finalModelPath)) {
      console.log(chalk.yellow(`  Final model not found: ${finalModelPath} (final pass will use live transcript)`));
      console.log(chalk.gray(`    Download: curl -L -o ${finalModelPath} https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin`));
    }
  }

  const captureBin = getCaptureBinPath(config);
  if (!existsSync(captureBin)) {
    errors.push(`AudioCapture not built: ${captureBin}. Run: ./native/AudioCapture/scripts/build.sh`);
  }

  return errors;
}

async function runSetup(opts: { enhanced: boolean } = { enhanced: false }) {
  const config = loadConfig();

  console.log("Checking dependencies...\n");

  let ok = true;

  const whisperPath = resolveWhisperBin(config);
  if (existsSync(whisperPath)) {
    console.log(chalk.green("  whisper-cli: ") + whisperPath);
  } else {
    console.log(chalk.red("  whisper-cli: NOT FOUND"));
    console.log(chalk.gray("    Install: brew install whisper-cpp"));
    ok = false;
  }

  const liveModelPath = resolveModelPath(config, "live");
  if (existsSync(liveModelPath)) {
    console.log(chalk.green("  live model: ") + liveModelPath);
  } else {
    console.log(chalk.red("  live model: NOT FOUND"));
    console.log(chalk.gray("    Download: curl -L -o ~/.meet/models/ggml-small.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin"));
    ok = false;
  }

  if (config.finalRetranscribe) {
    const finalModelPath = resolveModelPath(config, "final");
    if (existsSync(finalModelPath)) {
      console.log(chalk.green("  final model: ") + finalModelPath);
      console.log(chalk.gray("    Timed echo filtering compares microphone and system speech on the capture clock."));
      if (config.diarizationEnabled) {
        console.log(chalk.gray("    Diarization uses word timing when available to split speaker changes."));
      }
    } else {
      console.log(chalk.yellow("  final model: NOT FOUND (final retranscription disabled)"));
      console.log(chalk.gray("    Download: curl -L -o ~/.meet/models/ggml-medium.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin"));
    }
  }

  const captureBin = getCaptureBinPath(config);
  if (existsSync(captureBin)) {
    console.log(chalk.green("  AudioCapture: ") + captureBin);
  } else {
    console.log(chalk.red("  AudioCapture: NOT BUILT"));
    console.log(chalk.gray("    Build: ./native/AudioCapture/scripts/build.sh"));
    ok = false;
  }

  const analysisBin = resolveAnalysisBin(config);
  if (existsSync(analysisBin)) {
    console.log(chalk.green("  AudioAnalysis: ") + analysisBin);
    if (opts.enhanced) {
      console.log(chalk.gray("    Downloading diarization + Parakeet CoreML models, one-time, ~1 GB..."));
      try {
        execFileSync(analysisBin, ["models", "--ensure"], { stdio: "inherit" });
      } catch {
        console.log(chalk.yellow("    Model download/verify failed (speaker diarization and Parakeet A/B pass will be skipped until fixed)"));
      }
    } else {
      console.log(chalk.gray("    Diarization + Parakeet CoreML models not verified — read-only check. Run: meet setup --enhanced (downloads ~1 GB)"));
    }
  } else {
    console.log(chalk.yellow("  AudioAnalysis: NOT BUILT (speaker diarization and Parakeet A/B pass disabled, optional)"));
    console.log(chalk.gray("    Build: cd native/AudioCapture && swift build --product AudioAnalysis -c release"));
  }

  const outputDir = expandPath(config.outputDir);
  await mkdir(outputDir, { recursive: true });
  console.log(chalk.green("  output dir: ") + outputDir);

  try {
    const opencodePath = execSync("which opencode 2>/dev/null", { encoding: "utf-8" }).trim();
    console.log(chalk.green("  opencode: ") + opencodePath);
    console.log(chalk.gray(`    index.md on recordings: ${config.opencodeIndexPass ? "enabled" : "disabled (set opencodeIndexPass: true in config.json)"}`));
  } catch {
    console.log(chalk.yellow("  opencode: NOT FOUND (optional, for s/a hotkeys during recording)"));
    console.log(chalk.gray("    Install: https://opencode.ai"));
  }

  console.log();
  if (ok) {
    console.log(chalk.green("All checks passed. Ready to record."));
  } else {
    console.log(chalk.yellow("Some checks failed. Fix above issues before recording."));
    // P2-7: "Some checks failed" used to exit 0 — scripts and CI could not
    // distinguish a healthy machine from a broken one.
    process.exitCode = 1;
  }
}

async function runDoctor(mode: "mic" | "full") {
  const config = loadConfig();
  const setupErrors = checkSetup(config, mode);
  if (setupErrors.length > 0) {
    for (const e of setupErrors) {
      console.log(chalk.red(e));
    }
    process.exit(1);
  }

  const analysisBin = resolveAnalysisBin(config);
  if (existsSync(analysisBin)) {
    console.log(chalk.green(`AudioAnalysis: ${analysisBin}`));
    const cacheDir = join(homedir(), "Library", "Application Support", "FluidAudio");
    console.log(existsSync(cacheDir)
      ? chalk.green(`  models cache: ${cacheDir}`)
      : chalk.yellow("  models cache: not found (run meet setup --enhanced to download, ~1 GB)"));
  } else {
    console.log(chalk.yellow("AudioAnalysis: not built (speaker diarization and Parakeet A/B pass disabled)"));
  }

  // P2: report whisper's active compute device. The probe runs `whisper-cli
  // --help`, whose backend-init log tells us whether Metal loaded (free — no
  // transcription). whisper.cpp exposes no positive `--metal` flag (GPU is on
  // by default; only `-ng`/`--no-gpu` and `-dev N` exist), so we report the
  // device only — there is no flag to emit or surface.
  const whisperBin = resolveWhisperBin(config);
  const compute = await detectWhisperCompute(whisperBin);
  if (compute.metalActive) {
    const dev = compute.gpuName ? ` — ${compute.gpuName}` : "";
    console.log(chalk.green(`compute: Metal${dev}`));
  } else if (compute.backendLines.length > 0) {
    console.log(chalk.yellow("compute: CPU (no Metal backend loaded)"));
    for (const l of compute.backendLines) console.log(chalk.gray(`  ${l.trim()}`));
  } else {
    console.log(chalk.yellow("compute: unknown (whisper-cli --help unavailable)"));
  }

  // P3: confirm whether batch/live model spawns are QoS-lowered so the Swift
  // capture keeps priority during recording.
  const qosAvailable = isTaskpolicyAvailable();
  if (config.lowerProcessPriority && qosAvailable) {
    console.log(chalk.green("process priority: taskpolicy -c utility (whisper/AudioAnalysis lowered; capture keeps priority)"));
  } else {
    const why = !qosAvailable ? "taskpolicy unavailable" : "disabled (lowerProcessPriority: false)";
    console.log(chalk.yellow(`process priority: off (${why})`));
  }

  if (config.attentionAlerts) {
    const triggers = getTriggers(config);
    console.log(chalk.green(`triggers: ${triggers.triggerCount} loaded from ${expandPath(config.triggersPath)}`));
    const testAlert: AttentionAlert = {
      trigger: "test",
      snippet: "meet doctor test notification",
      timestamp: new Date().toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
      chunkIndex: 0,
      recapEntries: 0,
    };
    try {
      await sendMacNotification(testAlert, config.attentionSound);
      console.log(chalk.gray("Sent a test notification. If no banner appeared, allow notifications for your terminal app in System Settings → Notifications."));
    } catch (err) {
      console.log(chalk.yellow(`Test notification failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  } else {
    console.log(chalk.yellow("attention alerts: disabled"));
  }

  if (config.summaryEnabled) {
    console.log(chalk.green(`summary: enabled (every ${config.summaryIntervalChunks} chunks, top ${config.summaryTopN}/${config.summaryWindowMaxEntries} window, pause @ cpu>${config.summaryCpuThresholdLoad} or mem<${config.summaryMemThresholdMb}MB)`));
  } else {
    console.log(chalk.yellow("summary: disabled"));
  }

  if (config.speakerRegistryEnabled) {
    const registry = loadRegistry(config.speakerRegistryPath);
    const active = registry.speakers.filter((s) => !s.quarantined).length;
    const live = config.liveSpeakerLabels
      ? `live labels on (registry identification threshold ${config.liveSpeakerMatchThreshold})`
      : "live labels off";
    const selfPrint = registry.speakers.some((s) => s.isSelf && !s.quarantined)
      ? "self print enrolled"
      : "no self print (run `meet speakers enroll-self` to split \"Me\" from bleed on mic-channel meetings)";
    const micDiar = config.micDiarizationEnabled
      ? "mic diarization on (voiceprint and capture-time matching)"
      : "mic diarization off (micDiarizationEnabled: true splits a mic-only dialogue into Me/Speaker N)";
    console.log(chalk.green(`speaker registry: enabled (${active} active, ${registry.speakers.length} total) @ ${expandPath(config.speakerRegistryPath)}, final match threshold ${config.speakerMatchThreshold}, ${live}, ${selfPrint}, ${micDiar}`));
  } else {
    console.log(chalk.yellow("speaker registry: disabled (set speakerRegistryEnabled: true in ~/.meet/config.json) — also gates live speaker labels"));
  }

  const sessionDir = await mkdtemp(join(tmpdir(), "meet-doctor-"));
  const captureBin = getCaptureBinPath(config);
  const chunkDurationSeconds = 5;
  const captureArgs = [
    "--output-dir", sessionDir,
    "--chunk-duration", String(chunkDurationSeconds),
    "--mode", mode,
    "--silence-timeout", "0",
  ];

  console.log(chalk.cyan(`Running ${mode} capture doctor...`));
  if (mode === "full") {
    console.log(chalk.gray("Speak into the mic and play meeting/system audio for about 12 seconds."));
  } else {
    console.log(chalk.gray("Speak into the mic for about 12 seconds."));
  }

  const captureProcess = spawn(captureBin, captureArgs, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  captureProcess.stderr?.on("data", () => {});

  await new Promise((resolve) => setTimeout(resolve, 12_000));
  captureProcess.kill("SIGINT");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      captureProcess.kill("SIGKILL");
      resolve();
    }, 5_000);
    captureProcess.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  const files = await readdir(sessionDir);
  const micFiles = files.filter((f) => chunkFileRegex("mic").test(f)).sort();
  const sysFiles = files.filter((f) => chunkFileRegex("sys").test(f)).sort();

  const micAnalyses = await Promise.all(micFiles.map((f) => analyzeWavFileWithSamples(join(sessionDir, f))));
  const sysAnalyses = await Promise.all(sysFiles.map((f) => analyzeWavFileWithSamples(join(sessionDir, f))));

  const unreadable = [...micAnalyses, ...sysAnalyses].filter((a) => !a.ok).length;

  const loudMic = micAnalyses.filter((a) => a.ok && !isBelowSpeechThreshold("mic", a.metrics, config, a.samples));
  const loudSys = sysAnalyses.filter((a) => a.ok && !isBelowSpeechThreshold("sys", a.metrics, config, a.samples));

  console.log(chalk.gray(`mic chunks: ${micFiles.length}, loud mic chunks: ${loudMic.length}`));
  if (mode === "full") {
    console.log(chalk.gray(`sys chunks: ${sysFiles.length}, loud sys chunks: ${loudSys.length}`));
  }
  // P2-2: unreadable chunk WAVs are excluded from the loud counts (never
  // counted as silence — fail closed), and surfaced as their own problem.
  if (unreadable > 0) {
    console.log(chalk.yellow(`${unreadable} chunk WAV(s) could not be read — excluded from the counts above, not treated as silence.`));
  }

  let ok = true;
  if (micFiles.length === 0) {
    console.log(chalk.red("Mic capture produced no finalized chunks."));
    ok = false;
  } else if (loudMic.length === 0) {
    console.log(chalk.red("Mic capture produced only silent/near-silent chunks."));
    ok = false;
  }

  if (mode === "full") {
    if (sysFiles.length === 0) {
      console.log(chalk.red("System capture produced no finalized chunks."));
      ok = false;
    } else if (loudSys.length === 0) {
      console.log(chalk.red("System capture produced only silent/near-silent chunks."));
      ok = false;
    }
  }

  if (ok) {
    console.log(chalk.green("Doctor check passed."));
  } else {
    console.log(chalk.yellow(`Artifacts kept for inspection: ${sessionDir}`));
    process.exit(1);
  }

  await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
}

async function runForegroundFinalize(sessionDir: string) {
  console.log(chalk.cyan(`Finalizing: ${sessionDir}`));
  try {
    const result = await finalizeSession(sessionDir, {
      foreground: true,
      pauseForActiveRecording: true,
      onProgress: (msg) => {
        process.stdout.write(`\r${chalk.gray(msg)}  `);
        if (msg.startsWith("Done:") || msg.startsWith("Retry needed:") || msg.startsWith("Transcribed")) {
          process.stdout.write("\n");
        }
      },
    });
    for (const w of result.warnings) console.log(chalk.yellow(w));
    if (result.session.status === "error") process.exitCode = 1;
  } catch (err) {
    console.log(chalk.red(`Finalization failed: ${err instanceof Error ? err.message : String(err)}`));
    console.log(chalk.yellow(`Recoverable session: ${sessionDir}`));
    process.exitCode = 1;
  }
}

async function runRename(meetingDir: string, speakerId: string, newName: string) {
  const dir = expandPath(meetingDir);
  const config = loadConfig();
  try {
    const result = await renameSpeaker(dir, speakerId, newName, {
      speakerRegistryEnabled: config.speakerRegistryEnabled,
      registryPath: config.speakerRegistryPath,
    });
    const summary = result.files
      .map((f) => {
        const bits: string[] = [];
        if (f.bodyMatches > 0) bits.push(`body ${f.bodyMatches}`);
        if (f.footerMatches > 0) bits.push(`footer ${f.footerMatches}`);
        if (f.indexMatches > 0) bits.push(`${f.indexMatches}`);
        return `${f.file} (${bits.join(", ")})`;
      })
      .join(", ");
    console.log(chalk.green(`renamed ${speakerId} → ${newName}: ${summary}`));

    const totalBody = result.files.reduce((n, f) => n + f.bodyMatches, 0);
    if (totalBody === 0) {
      console.log(chalk.yellow(`  (no transcript entries found for ${speakerId} — they may not have spoken)`));
    }

    if (result.registryUpdated) {
      console.log(chalk.gray(`  cross-session registry updated: future meetings will auto-label this voice "${newName}"`));
    }
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

// Spawned synchronously by the menu bar (mirrors `meet tag`). Only drops the
// retitle-request.json marker — the live Recorder is the sole owner of the actual
// rename (see recorder.ts:applyPendingRetitle), since it's the only process that
// can move its own output folder without racing its own writes.
async function runRetitle(sessionDir: string, newTitle: string) {
  const dir = expandPath(sessionDir);
  const lock = readActiveRecordingLock();
  if (!lock || lock.sessionDir !== dir) {
    console.log(chalk.red("No active recording for this session."));
    process.exit(1);
  }

  const session = await readSession(dir);
  if (!session) {
    console.log(chalk.red(`session.json not found: ${dir}`));
    process.exit(1);
  }

  const config = loadConfig();
  const newOutputDir = getOutputDir(config, newTitle, new Date(session.startedAt));
  const currentOutputDir = dirname(session.outputFile);
  if (newOutputDir === currentOutputDir) {
    return; // same slug as today — no-op
  }

  await writeAtomic(
    join(dir, "retitle-request.json"),
    JSON.stringify({ title: newTitle, newOutputDir }),
  );
}

// Spawned synchronously by the menu bar's notch panel (mirrors `meet retitle`).
// Only drops the ask-request.json marker — the live Recorder runs the actual
// opencode question on its 5s tick (see recorder.ts:applyPendingAskQuestion),
// since it owns the opencodeRunning guard shared with the interactive `a` hotkey.
async function runAsk(sessionDir: string, question: string) {
  const dir = expandPath(sessionDir);
  const lock = readActiveRecordingLock();
  if (!lock || lock.sessionDir !== dir) {
    console.log(chalk.red("No active recording for this session."));
    process.exit(1);
  }

  const id = nanoid(12);
  await writeAtomic(
    join(dir, "ask-request.json"),
    JSON.stringify({ id, question }),
  );
}

async function runLink(meetingDir: string, repoPath: string) {
  const dir = expandPath(meetingDir);
  const repo = expandPath(repoPath);
  try {
    const result = await linkRepoToMeeting(dir, repo);
    console.log(chalk.green(`${result.replaced ? "updated" : "linked"} repo in ${result.metaPath}`));
    console.log(chalk.gray(`  ${result.repoLine}`));
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

async function runSpeakersList() {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled. Set speakerRegistryEnabled: true in ~/.meet/config.json"));
    return;
  }

  const registry = loadRegistry(config.speakerRegistryPath);
  const speakers = [...registry.speakers].sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  if (speakers.length === 0) {
    console.log(chalk.gray(`No registry speakers yet (${expandPath(config.speakerRegistryPath)}).`));
    return;
  }

  console.log(chalk.cyan(`${speakers.length} speaker(s) in registry:\n`));
  for (const s of speakers) {
    const name = s.name ? chalk.green(s.name) : (s.isSelf ? chalk.cyan("[self]") : chalk.gray("(unnamed)"));
    const flagged = s.quarantined ? chalk.yellow(" [quarantined]") : "";
    console.log(`  ${chalk.bold(s.id)}  ${name}${flagged}`);
    console.log(chalk.gray(`    matches: ${s.matchCount} | backend: ${s.backend} | first: ${s.sourceMeetingId} | ${s.createdAt}`));
  }

  const logPath = matchesLogPath(config.speakerRegistryPath);
  if (existsSync(logPath)) {
    try {
      const raw = await readFile(logPath, "utf-8");
      const lines = raw.split("\n").filter(Boolean).slice(-10);
      if (lines.length > 0) {
        console.log(chalk.cyan("\nRecent matches.log:"));
        for (const line of lines) console.log(chalk.gray(`  ${line}`));
      }
    } catch {}
  }
}

async function runSpeakersSuggestCommand(meetingDir: string) {
  const dir = expandPath(meetingDir);
  try {
    const lines = await runSpeakersSuggest(dir);
    for (const line of lines) console.log(line);
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

async function runSpeakersForget(globalId: string) {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled."));
    process.exit(1);
  }

  // Serialize against concurrent finalize/rename — both also do load → mutate →
  // save on the registry file under this lock. Without it, a background finalize
  // could clobber this forget (or vice versa).
  const locked = acquireRegistryLock(`forget ${globalId}`);
  if (!locked) {
    console.log(chalk.red("Registry busy: another speaker-registry write is running, retry in a moment."));
    process.exit(1);
  }
  try {
    const registry = loadRegistry(config.speakerRegistryPath);
    if (!forgetSpeaker(registry, globalId)) {
      console.log(chalk.red(`No registry speaker with id ${globalId}`));
      process.exit(1);
    }
    await saveRegistry(registry, config.speakerRegistryPath);
    console.log(chalk.green(`Forgot ${globalId}; its voice will re-register fresh in the next meeting.`));
  } finally {
    releaseRegistryLock();
  }
}

function runSpeakersIdentifyCommand(globalId: string | undefined, opts: { full?: boolean; dupThreshold: number }) {
  const config = loadConfig();
  const lines = runSpeakersIdentify(
    { outputDir: config.outputDir, registryPath: config.speakerRegistryPath },
    globalId,
    { dupThreshold: opts.dupThreshold, full: opts.full },
  );
  for (const line of lines) console.log(line);
}

async function runSpeakersReviewCommand(globalId: string | undefined) {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled."));
    process.exit(1);
  }

  try {
    const outcome = await runSpeakersReview(
      { outputDir: config.outputDir, registryPath: config.speakerRegistryPath },
      globalId,
    );
    if (outcome.named.length > 0) console.log(chalk.green(`Named ${outcome.named.length} voice(s).`));
    if (outcome.remaining > 0) console.log(chalk.gray(`${outcome.remaining} unnamed voice(s) left — run \`meet speakers review\` again.`));
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

async function runSpeakersName(globalId: string, newName: string, opts: { backfill: boolean }) {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled."));
    process.exit(1);
  }

  try {
    const result = await nameRegistrySpeaker(
      { outputDir: config.outputDir, registryPath: config.speakerRegistryPath },
      globalId,
      newName,
      { backfill: opts.backfill },
    );
    console.log(chalk.green(`Named ${globalId} → "${newName}"; future meetings auto-apply it.`));
    if (result.backfill) {
      const b = result.backfill;
      if (b.meetingsTried === 0) {
        console.log(chalk.gray("No past meeting references this voice — nothing to backfill."));
      } else {
        console.log(chalk.green(`Backfilled ${b.patched}/${b.meetingsTried} meeting(s).`));
        for (const f of b.failures) console.log(chalk.yellow(`  ${f.dir}: ${f.error}`));
      }
    }
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

async function runSpeakersMerge(keepId: string, dropId: string) {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled."));
    process.exit(1);
  }

  try {
    const { kept, meetingsRewritten } = await mergeRegistrySpeakers(
      { outputDir: config.outputDir, registryPath: config.speakerRegistryPath },
      keepId,
      dropId,
    );
    console.log(chalk.green(`Merged ${dropId} into ${keepId}${kept.name ? ` ("${kept.name}")` : ""}; re-pointed ${meetingsRewritten} meeting(s).`));
  } catch (err) {
    console.log(chalk.red(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

// Records a short mic-only clip, diarizes it, and stores the resulting
// voiceprint as an isSelf registry entry (see speaker-registry.ts). Used by
// runMicDiarizationStep (finalize.ts) to split "Me" from other speakers when
// a call never went through this Mac and everyone lands on the mic channel.
// Chunk duration stays short (5s) regardless of --seconds so a few finalized
// chunks always survive the kill, even if the process is killed mid-chunk.
async function runSpeakersEnrollSelf(seconds: number) {
  const config = loadConfig();
  if (!config.speakerRegistryEnabled) {
    console.log(chalk.yellow("Speaker registry is disabled. Set speakerRegistryEnabled: true in ~/.meet/config.json"));
    process.exit(1);
  }

  const captureBin = getCaptureBinPath(config);
  if (!existsSync(captureBin)) {
    console.log(chalk.red(`AudioCapture not built: ${captureBin}. Run: ./native/AudioCapture/scripts/build.sh`));
    process.exit(1);
  }
  const analysisBin = resolveAnalysisBin(config);
  if (!existsSync(analysisBin)) {
    console.log(chalk.red(`AudioAnalysis not built: ${analysisBin}. Run: cd native/AudioCapture && swift build --product AudioAnalysis -c release`));
    process.exit(1);
  }

  const sessionDir = await mkdtemp(join(tmpdir(), "meet-enroll-self-"));
  const captureArgs = [
    "--output-dir", sessionDir,
    "--chunk-duration", "5",
    "--mode", "mic",
    "--silence-timeout", "0",
  ];

  console.log(chalk.cyan(`Recording ~${seconds}s of your voice — speak alone, in a quiet room...`));
  const captureProcess = spawn(captureBin, captureArgs, { stdio: ["ignore", "ignore", "pipe"] });
  captureProcess.stderr?.on("data", () => {});

  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  captureProcess.kill("SIGINT");
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => { captureProcess.kill("SIGKILL"); resolve(); }, 5_000);
    captureProcess.once("exit", () => { clearTimeout(timer); resolve(); });
  });

  try {
    const files = await readdir(sessionDir);
    const micFiles = files.filter((f) => chunkFileRegex("mic").test(f));
    if (micFiles.length === 0) {
      console.log(chalk.red("No mic audio captured."));
      process.exit(1);
    }

    const { wavPath } = await concatMicChunks(sessionDir);
    let segments, embeddings;
    try {
      ({ segments, embeddings } = await runDiarizer(config, wavPath));
    } finally {
      await cleanupMicConcat(sessionDir);
    }

    const rawIds = [...new Set(segments.map((s) => s.speaker))];
    if (rawIds.length === 0) {
      console.log(chalk.red("No speech detected — try again, closer to the mic."));
      process.exit(1);
    }
    if (rawIds.length > 1) {
      console.log(chalk.red(`Multiple voices detected (${rawIds.length}) — record alone in a quiet room.`));
      process.exit(1);
    }

    const emb = embeddings[rawIds[0]];
    if (!Array.isArray(emb) || emb.length === 0) {
      console.log(chalk.red("Diarizer produced no voiceprint for this recording — try again."));
      process.exit(1);
    }

    const locked = acquireRegistryLock("enroll-self");
    if (!locked) {
      console.log(chalk.red("Registry busy: another speaker-registry write is running, retry in a moment."));
      process.exit(1);
    }
    try {
      const registry = loadRegistry(config.speakerRegistryPath);
      const speaker = registerSpeaker(emb, "<enroll-self>", registry, "diarizer-manager", () => new Date(), true);
      await saveRegistry(registry, config.speakerRegistryPath);
      console.log(chalk.green(`Enrolled self voice: ${speaker.id}`));
      console.log(chalk.gray("Mic-only recordings with more than one voice will now split \"Me\" from other speakers (set micDiarizationEnabled: true in ~/.meet/config.json)."));
    } finally {
      releaseRegistryLock();
    }
  } finally {
    await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function listMeetings() {
  const config = loadConfig();
  const outputDir = expandPath(config.outputDir);

  if (!existsSync(outputDir)) {
    console.log("No meetings found.");
    return;
  }

  const entries = (await readdir(outputDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();

  if (entries.length === 0) {
    console.log("No meetings found.");
    return;
  }

  for (const name of entries) {
    console.log(`  ${name}`);
  }
}

function which(cmd: string): string | null {
  try {
    const out = execSync(`command -v ${cmd} 2>/dev/null`, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

// Resolve the runner the menu bar app should spawn: `node <main.js> start <title> --headless`.
// Resolution: menuBarMeetBin config override → realpath of the running dist/main.js
// (authoritative for local dev, npm link, and global installs — `meet bin-path` always runs
// from within meet, so process.argv[1] is the real JS file) → repo dist/main.js fallback.
// `node` always via `which node` with /opt/homebrew/bin/node fallback.
function resolveRunnerPaths(config: Config): { node: string; main: string; meet: string } {
  const node = which("node") ?? "/opt/homebrew/bin/node";

  if (config.menuBarMeetBin && config.menuBarMeetBin.trim() !== "") {
    const main = expandPath(config.menuBarMeetBin);
    return { node, main, meet: which("meet") ?? main };
  }

  // process.argv[1] is always the JS entry when Node runs a script (npm link,
  // local, or global). Fail loudly instead of guessing a path that wouldn't exist
  // on any other machine.
  const argv1 = process.argv[1];
  if (!argv1) throw new Error("meet bin-path: cannot resolve main.js (process.argv[1] is unset)");
  const argvMain = realpathSync(argv1);
  return { node, main: argvMain, meet: which("meet") ?? argvMain };
}
