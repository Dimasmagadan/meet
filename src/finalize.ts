import { readFile, readdir, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Session, Config, TranscriptEntry, FinalizeProgress, EntryRecord } from "./types.js";
import { loadConfig, resolveModelPath, resolveAnalysisBin, writeAtomic } from "./storage.js";
import { Pipeline } from "./pipeline.js";
import { copyLiveTranscript, runFinalPass } from "./final-pass.js";
import { entriesFromSession, compareRecordedEntries, mergeAdjacentSegments, rewriteMarkdown, parseTranscriptEntries, transcriptEntriesToMap } from "./assembler.js";
import { acquireFinalizerLock, releaseFinalizerLock, isActiveRecording, acquireGlobalFinalPassLock, releaseGlobalFinalPassLock, readGlobalFinalPassLock, acquireRegistryLock, releaseRegistryLock } from "./locks.js";
import { analyzeWavFileWithSamples, passesSilenceGate } from "./audio-metrics.js";
import { applyCaptureTiming, readCaptureTiming, projectSpeechToCaptureTime, type CaptureTiming } from "./capture-timing.js";
import { readEntryRecords } from "./entries-store.js";
import { concatSysChunks, concatMicChunks, runDiarizer, assignSpeakers, assignLabeledSpeakers, relabelSegments, cleanupSysConcat, cleanupMicConcat, buildSpeakerLabelMap, buildEmbeddingsByLabel, computeChunkOffsets, mergeMicClustersWithSys, type DiarSegment, type ChunkOffset } from "./diarization.js";
import { runDiarizationAbPass } from "./diarization-ab.js";
import { computeTalkTime } from "./talk-time.js";
import type { TalkTimeStats } from "./talk-time.js";
import { chunkFileRegex } from "./regex-utils.js";
import { runMicEchoAttributionStep } from "./mic-echo.js";
import { runParakeetPass } from "./parakeet-pass.js";
import { appendPostFinalizeNote } from "./summary.js";
import { runOpencodeIndex } from "./opencode.js";
import { makeDeadline, throttleHold, type PressureSensor } from "./system-monitor.js";
import { sendPlainNotification } from "./attention.js";
import { timedEchoMatcher, type SpeechProjection } from "./filters.js";
import type { WhisperSegment } from "./whisper-segments.js";
import { loadRegistry, saveRegistry, applyRegistryToSpeakers, appendMatchesLog, matchesLogPath, matchSelf, selfScore, type SpeakerBackend } from "./speaker-registry.js";

// Re-applies the registry's display-name overrides to the Talk Time footer
// rows. `computeTalkTime` reads canonical "Speaker N" labels off the segments
// (which deliberately stay canonical for `meet rename` validation), but the
// body's entry labels were overridden by `applySpeakerRegistry`. Without this,
// the footer sticks on "Speaker 1" while the body says "Женя" — and rename
// can't repair it because speakerNames maps canonical→name, so the rename
// regex looks for a label the file never had.
export function applyLabelOverridesToTalkTime(
  stats: TalkTimeStats,
  labelOverrides: Map<string, string>,
): TalkTimeStats {
  if (labelOverrides.size === 0) return stats;
  const speakers = stats.speakers.map((row) => {
    const override = labelOverrides.get(row.label);
    return override ? { ...row, label: override } : row;
  });
  return { ...stats, speakers };
}

const PROGRESS_WRITE_INTERVAL_MS = 1000;

export interface FinalizeOptions {
  foreground: boolean;
  pauseForActiveRecording: boolean;
  onProgress?: (msg: string) => void;
}

export interface FinalizeResult {
  session: Session;
  entries: TranscriptEntry[];
  warnings: string[];
}

function makeProgress(phase: FinalizeProgress["phase"], done: number, total: number, message: string | null = null): FinalizeProgress {
  return { phase, done, total, message, pid: process.pid, updatedAt: new Date().toISOString() };
}

export function createDebouncedProgressWriter(session: Session) {
  let lastWriteTime = 0;
  let pendingProgress: FinalizeProgress | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // P3 (§7 row 9): the debounced timer fires flush() un-awaited — dispose()
  // must await that in-flight write or it can land AFTER the terminal
  // session.json (done/error) and overwrite it.
  let inFlight: Promise<void> | null = null;

  const flush = async () => {
    if (pendingProgress) {
      session.finalize = pendingProgress;
      await writeAtomic(join(session.sessionDir, "session.json"), JSON.stringify(session, null, 2)).catch(() => {});
      pendingProgress = null;
    }
    timer = null;
  };

  const update = async (progress: FinalizeProgress) => {
    session.finalize = progress;
    pendingProgress = progress;
    const now = Date.now();
    if (now - lastWriteTime >= PROGRESS_WRITE_INTERVAL_MS) {
      lastWriteTime = now;
      inFlight = flush();
      await inFlight;
    } else if (!timer) {
      timer = setTimeout(() => { lastWriteTime = Date.now(); inFlight = flush(); }, PROGRESS_WRITE_INTERVAL_MS);
    }
  };

  const forceFlush = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    lastWriteTime = Date.now();
    inFlight = flush();
    await inFlight;
  };

  // Cancels a pending debounced flush without running it, and waits out any
  // in-flight write. Terminal session.json writes (status done/error)
  // already carry the final progress state, so a stale scheduled flush
  // firing after them — possibly mid `rm(sessionDir)`, or clobbering the
  // error write with old progress (N3) — serves no purpose and must not run.
  const dispose = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    pendingProgress = null;
    if (inFlight) {
      try { await inFlight; } catch {}
      inFlight = null;
    }
  };

  return { update, forceFlush, dispose };
}

async function filterEntriesByAudio(
  entries: TranscriptEntry[],
  session: Session,
  config: Config,
): Promise<TranscriptEntry[]> {
  if (!config.silenceGate) return entries;

  const filtered: TranscriptEntry[] = [];

  for (const entry of entries) {
    const wav = `${entry.source}-${String(entry.chunkIndex).padStart(3, "0")}.wav`;
    const wavPath = join(session.sessionDir, wav);
    const analysis = await analyzeWavFileWithSamples(wavPath);
    // P2-2: a WAV whose contents cannot be read is never evidence of silence
    // (fail closed) — keep the entry rather than drop it on an I/O error.
    if (!analysis.ok || passesSilenceGate(analysis.metrics.rmsDb, entry.source, config, analysis.samples)) {
      filtered.push(entry);
    }
  }

  return filtered;
}

export async function filterStoredEntriesByAudio(
  entries: TranscriptEntry[],
  stored: Map<string, number>,
  session: Session,
  config: Config,
  recoveredSources = new Map<string, "mic" | "sys">(),
): Promise<TranscriptEntry[]> {
  const filtered: TranscriptEntry[] = [];

  for (const entry of entries) {
    let source = entry.source;
    const indexKey = String(entry.chunkIndex).padStart(3, "0");
    // Markdown round-trip repair (B11): a mic chunk relabeled "Speaker N" by
    // mic-diarization/mic-echo renders as `**[...] Speaker N:**`, and
    // parseTranscriptEntries maps anything that isn't "Me" back to sys. On the
    // crash-recovery path that entry then looks for a sys-NNN.wav that doesn't
    // exist (mic mode has none), scored -Infinity and dropped — losing the
    // text. Recover it to the source whose WAV actually exists.
    //
    // In full mode, only trust the persisted entry assignment from a prior
    // finalization. A missing sys WAV alone is ambiguous: it could be a lost
    // remote-audio chunk or a mic entry rendered under a Speaker N label.
    if (!existsSync(join(session.sessionDir, `${source}-${indexKey}.wav`))) {
      const other: "mic" | "sys" = source === "mic" ? "sys" : "mic";
      const assignmentKey = entry.speaker ? `${entry.chunkIndex}\u0000${entry.speaker}` : "";
      const assignedSource = recoveredSources.get(assignmentKey);
      if (
        existsSync(join(session.sessionDir, `${other}-${indexKey}.wav`)) &&
        (session.mode === "mic" || assignedSource === other)
      ) {
        source = other;
      }
    }

    const recoveredEntry = source === entry.source ? entry : { ...entry, source };
    if (!config.silenceGate) {
      filtered.push(recoveredEntry);
      continue;
    }

    const key = `${source}-${indexKey}`;
    const storedRms = stored.get(key);
    if (storedRms !== undefined && passesSilenceGate(storedRms, source, config)) {
      filtered.push(recoveredEntry);
      continue;
    }

    // The stored whole-window RMS cannot rule out a short burst of speech.
    const wavPath = join(session.sessionDir, `${key}.wav`);
    if (!existsSync(wavPath)) continue;
    const analysis = await analyzeWavFileWithSamples(wavPath);
    if (!analysis.ok || passesSilenceGate(analysis.metrics.rmsDb, source, config, analysis.samples)) {
      filtered.push(recoveredEntry);
    }
  }

  return filtered;
}

async function readRecoveredSources(outputFile: string): Promise<Map<string, "mic" | "sys">> {
  try {
    const raw = JSON.parse(await readFile(join(dirname(outputFile), "speakers.json"), "utf-8")) as {
      speakerNames?: Record<string, string>;
      entryAssignments?: Array<{ source?: "mic" | "sys"; chunkIndex?: number; speaker?: string | null }>;
    };
    const canonicalByLabel = new Map<string, string>();
    const labelByCanonical = new Map<string, string>();
    for (const [canonical, label] of Object.entries(raw.speakerNames ?? {})) {
      canonicalByLabel.set(label, canonical);
      labelByCanonical.set(canonical, label);
    }
    const sources = new Map<string, "mic" | "sys">();
    for (const assignment of raw.entryAssignments ?? []) {
      if (!assignment.source || !Number.isSafeInteger(assignment.chunkIndex) || !assignment.speaker) continue;
      const canonical = canonicalByLabel.get(assignment.speaker) ?? assignment.speaker;
      sources.set(`${assignment.chunkIndex}\u0000${canonical}`, assignment.source);
      sources.set(`${assignment.chunkIndex}\u0000${assignment.speaker}`, assignment.source);
      const displayLabel = labelByCanonical.get(canonical);
      if (displayLabel) sources.set(`${assignment.chunkIndex}\u0000${displayLabel}`, assignment.source);
    }
    return sources;
  } catch {
    return new Map();
  }
}

// entriesFromSession reconstructs one entry per chunk. Keep the original
// entries when that text came from the recovery snapshot or markdown.
export function mergeRecoveryEntries(
  sessionEntries: TranscriptEntry[],
  fallbackEntries: TranscriptEntry[],
  baseResults: Map<string, string>,
): TranscriptEntry[] {
  const chunkKey = (entry: TranscriptEntry) => `${entry.source}-${String(entry.chunkIndex).padStart(3, "0")}`;
  const fallbackText = transcriptEntriesToMap(fallbackEntries);
  const currentText = transcriptEntriesToMap(sessionEntries);
  const recover = new Set<string>();
  for (const [key, text] of fallbackText) {
    const current = currentText.get(key);
    if (current !== undefined && current !== text) continue;
    recover.add(key);
    if (!baseResults.has(key)) baseResults.set(key, text);
  }
  return [
    ...sessionEntries.filter((entry) => !recover.has(chunkKey(entry))),
    ...fallbackEntries.filter((entry) => entry.text && recover.has(chunkKey(entry))),
  ].sort(compareRecordedEntries);
}

// Apply recovery precedence: stored JSONL, then the prior transcript, then
// the live queue drained by this finalization.
export function buildBaseResults(
  storedRecords: EntryRecord[],
  fallbackEntries: TranscriptEntry[],
  liveResults: Map<string, string>,
): Map<string, string> {
  const storedTextMap = new Map(
    storedRecords
      .filter((r) => r.text)
      .map((r) => [`${r.source}-${String(r.index).padStart(3, "0")}`, r.text] as const)
  );
  return new Map([...storedTextMap, ...transcriptEntriesToMap(fallbackEntries), ...liveResults]);
}

// P2-4 (SPEC_SAFETY_NET_2026-10-31 §4.4): either mic pass segmenting the
// channel means diarSegments already accounts for every audible mic span —
// the chunk-count fallback in computeTalkTime must then be skipped or it
// double-counts relabeled (still source:"mic") keys toward "Me".
// attributedKeys covers the all-dropped case: every match dropped as
// sys-covered echo leaves micSegments empty, but the sys speaker timeline
// already accounts for that speech, so the chunk-count fallback must not
// fire either (the review's 600s listen-only reproduction: Me 600s + Speaker
// 1 600s = 1200s total). Exported pure for the regression test.
export function deriveMicSegmented(
  micDiarSegmentCount: number,
  echoMicSegmentCount: number,
  echoAttributedKeyCount: number,
): boolean {
  return micDiarSegmentCount > 0 || echoMicSegmentCount > 0 || echoAttributedKeyCount > 0;
}

async function waitForInactiveRecording(
  session: Session,
  phase: FinalizeProgress["phase"],
  progressWriter: ReturnType<typeof createDebouncedProgressWriter>,
  onProgress?: (msg: string) => void,
): Promise<void> {
  while (isActiveRecording()) {
    // "waiting", not "paused": "paused" means the USER paused a live recording
    // (capture still alive, still owns the lock). This is a stopped session
    // held by a finalize pass — recording-state.ts classifies the two
    // differently, and conflating them made `meet status` need heuristics.
    session.status = "waiting";
    await progressWriter.update(makeProgress("waiting", session.finalize?.done ?? 0, session.finalize?.total ?? 0, "active recording, waiting"));
    onProgress?.("Waiting: active recording...");
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (session.status === "waiting") {
    session.status = "finalizing";
    await progressWriter.update(makeProgress(phase, session.finalize?.done ?? 0, session.finalize?.total ?? 0));
  }
}

async function waitForGlobalFinalPassSlot(
  sessionDir: string,
  session: Session,
  progressWriter: ReturnType<typeof createDebouncedProgressWriter>,
  onProgress?: (msg: string) => void,
): Promise<void> {
  while (!acquireGlobalFinalPassLock(sessionDir)) {
    const existing = readGlobalFinalPassLock();
    const msg = existing ? `waiting for final pass in ${existing.sessionDir}` : "waiting for final pass lock";
    session.status = "waiting";
    await progressWriter.update(makeProgress("waiting", session.finalize?.done ?? 0, session.finalize?.total ?? 0, msg));
    onProgress?.(`Waiting: ${msg}...`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (session.status === "waiting") {
    session.status = "finalizing";
    await progressWriter.update(makeProgress("final", session.finalize?.done ?? 0, session.finalize?.total ?? 0));
  }
}

interface DiarizationOutcome {
  entries: TranscriptEntry[];
  segments: DiarSegment[];
  speakersRecord: Record<string, unknown>;
  // canonical "Speaker N" -> display name (only populated when the registry
  // matched a named voice). The caller applies this to the Talk Time footer
  // rows so the footer stays in sync with the body, which already had entry
  // labels overridden inside this step.
  labelOverrides: Map<string, string>;
  // canonical "Speaker N" -> diarizer embedding, consumed by the mic-echo
  // attribution step (src/mic-echo.ts). Empty when diarization didn't run.
  embeddingsByLabel: Map<string, number[]>;
}

// Diarizes sys-source entries into "Speaker N" labels (F1). Fails open: any
// error leaves entries unmodified and records the failure in speakers.json
// instead of throwing, so diarization never blocks finalization.
export async function runDiarizationStep(
  session: Session,
  config: Config,
  entries: TranscriptEntry[],
  warn: (msg: string) => void,
  log: (msg: string) => void,
  sensor?: PressureSensor,
): Promise<DiarizationOutcome> {
  const speakersRecord: Record<string, unknown> = {
    version: 1,
    sessionId: session.id,
    diarization: { ok: false },
  };
  // §6.1 — the calendar-supplied attendee list, so `meet speakers suggest` (§6.3)
  // has a candidate name list even when diarization itself is disabled/failed.
  if (session.attendees && session.attendees.length > 0) {
    speakersRecord.calendarAttendees = session.attendees;
  }

  if (!config.diarizationEnabled) return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };
  if (session.mode !== "full") return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };
  if (!entries.some((e) => e.source === "sys")) return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };

  const analysisBin = resolveAnalysisBin(config);
  if (!existsSync(analysisBin)) {
    warn(`Diarization skipped: AudioAnalysis binary not found at ${analysisBin}, keeping Others labels`);
    speakersRecord.diarization = { ok: false, error: "AudioAnalysis binary not found" };
    return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };
  }

  let sysFileCount = 0;
  try {
    const files = await readdir(session.sessionDir);
    sysFileCount = files.filter((f) => chunkFileRegex("sys").test(f)).length;
  } catch {
    return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };
  }
  if (sysFileCount === 0) return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };

  const startedAt = Date.now();
  try {
    log("Diarization pass...");
    const { wavPath, offsets } = await concatSysChunks(session.sessionDir);
    try {
      // Single heavy CoreML call — one throttleHold with the whole diarize as
      // its budget (load back-off + hard pause while a recording is active).
      // Batch pass only; never blocks the live path.
      if (config.gateHeavyPasses) {
        await throttleHold(config, makeDeadline(config.gateBudgetMs), "diarization pass", { sensor });
      }
      const { segments: rawSegments, embeddings: rawEmbeddings } = await runDiarizer(config, wavPath);
      const segments = relabelSegments(rawSegments);
      const diarizedEntries = assignSpeakers(entries, segments, offsets, config.diarizationMinOverlap);
      const speakerIds = new Set(segments.map((s) => s.speaker));

      speakersRecord.diarization = { ok: true, speakerCount: speakerIds.size, binaryMs: Date.now() - startedAt };
      // Canonical segments stay in "Speaker N" form so `meet rename` can still
      // validate the requested id; display-name overrides land in entry labels +
      // speakerNames instead.
      speakersRecord.segments = segments;

      // Cross-session registry: match/register voices against prior meetings.
      // On a match with a known name, rewrites entry.speaker to that name so the
      // transcript + parakeet A/B both display it. Fails open (warns, never blocks).
      const labelOverrides = await applySpeakerRegistry(session, config, rawSegments, rawEmbeddings, diarizedEntries, speakersRecord, warn);

      speakersRecord.entryAssignments = diarizedEntries
        .filter((e) => e.source === "sys")
        .map((e) => ({ source: e.source, chunkIndex: e.chunkIndex, speaker: e.speaker ?? null }));

      if (config.diarizationAbPass) {
        await runDiarizationAbStep(session, config, wavPath, segments, rawSegments, rawEmbeddings, warn, log, sensor);
      }

      return {
        entries: diarizedEntries,
        segments,
        speakersRecord,
        labelOverrides,
        embeddingsByLabel: buildEmbeddingsByLabel(rawSegments, rawEmbeddings),
      };
    } finally {
      await cleanupSysConcat(session.sessionDir);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`Diarization failed: ${message}, keeping Others labels`);
    speakersRecord.diarization = { ok: false, error: message };
    return { entries, segments: [], speakersRecord, labelOverrides: new Map(), embeddingsByLabel: new Map() };
  }
}

// Matches/registers each diarized speaker's embedding against the cross-session
// registry (S1). When a matched voice already has a name, rewrites the matching
// entries' speaker label to that name (transcript + parakeet both display it).
// Persists globalSpeakerId/matchedName per canonical "Speaker N" into
// speakers.json so `meet rename` can later patch the registry entry. No-op when
// the registry is disabled or no embeddings were emitted. Fails open.
// Returns the labelOverrides so the caller can also patch the Talk Time footer
// (computed against canonical segments, which deliberately stay "Speaker N").
async function applySpeakerRegistry(
  session: Session,
  config: Config,
  rawSegments: DiarSegment[],
  rawEmbeddings: Record<string, number[]>,
  diarizedEntries: TranscriptEntry[],
  speakersRecord: Record<string, unknown>,
  warn: (msg: string) => void,
): Promise<Map<string, string>> {
  if (!config.speakerRegistryEnabled) return new Map();
  if (Object.keys(rawEmbeddings).length === 0) return new Map();

  const rawToLabel = buildSpeakerLabelMap(rawSegments);
  const embeddingsByLabel = new Map<string, number[]>();
  for (const [rawId, emb] of Object.entries(rawEmbeddings)) {
    const label = rawToLabel.get(rawId);
    if (label && Array.isArray(emb) && emb.length > 0) embeddingsByLabel.set(label, emb);
  }
  if (embeddingsByLabel.size === 0) return new Map();

  try {
    // Acquire before load (N7): loading first left a window where a
    // concurrent `meet rename`/`forget` (which correctly load under the lock)
    // could commit between this load and the eventual saveRegistry below,
    // and that commit would be silently overwritten (lost update).
    const registryLocked = acquireRegistryLock(`finalize ${session.id}`);
    if (!registryLocked) {
      warn("Registry busy (another speaker-registry write); skipping registry update");
      return new Map();
    }
    const registry = loadRegistry(config.speakerRegistryPath);
    const { labelOverrides, speakerMeta, matches } = applyRegistryToSpeakers(
      embeddingsByLabel,
      session.id,
      registry,
      config.speakerMatchThreshold,
      "diarizer-manager",
    );
    await saveRegistry(registry, config.speakerRegistryPath);
    await appendMatchesLog(matchesLogPath(config.speakerRegistryPath), matches).catch(() => {});

    if (labelOverrides.size > 0) {
      for (let i = 0; i < diarizedEntries.length; i++) {
        const e = diarizedEntries[i];
        if (e.source === "sys" && e.speaker && labelOverrides.has(e.speaker)) {
          diarizedEntries[i] = { ...e, speaker: labelOverrides.get(e.speaker)! };
        }
      }
      const speakerNames: Record<string, string> = {};
      for (const [label, name] of labelOverrides) speakerNames[label] = name;
      speakersRecord.speakerNames = speakerNames;
    }

    const speakerRegistry: Record<string, { globalSpeakerId: string; matchedName: string | null; score: number }> = {};
    for (const [label, meta] of speakerMeta) {
      speakerRegistry[label] = { globalSpeakerId: meta.globalSpeakerId, matchedName: meta.matchedName, score: meta.score };
    }
    speakersRecord.speakerRegistry = speakerRegistry;

    return labelOverrides;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`Speaker registry update failed: ${message}`);
    return new Map();
  } finally {
    releaseRegistryLock();
  }
}

interface MicDiarizationOutcome {
  entries: TranscriptEntry[];
  micDiarSegments: DiarSegment[];
  labelOverrides: Map<string, string>;
}

// How far under speakerMatchThreshold a mic cluster's cosine to the enrolled
// self print must sit before it counts as another speaker when no cluster
// cleared the threshold. The band in between keeps "Me" on purpose: degraded
// audio pulls the user's own cosine under the threshold but rarely this far,
// while a different person's voice usually sits well below it.
const MIC_SELF_FAR_MARGIN = 0.25;

// What the mic split decided, kept in speakers.json under `micDiarization`.
// The step used to return early without a trace, which left an all-"Me"
// meeting indistinguishable from one where it never ran.
export interface MicDiarizationRecord {
  outcome: "no-speech" | "skipped" | "me" | "split";
  reason?: string;
  selfThreshold: number;
  farBelow: number;
  clusters: Array<{ id: string; seconds: number; selfScore: number | null; label?: string }>;
  // Relabelled mic entries dropSplitMicEcho removed as echo of system speech.
  echoDropped?: number;
}

function recordMicDiarization(
  speakersRecord: Record<string, unknown>,
  outcome: MicDiarizationRecord["outcome"],
  reason: string | undefined,
  rawSegments: DiarSegment[],
  scores: Map<string, number | null>,
  threshold: number,
  labelByRaw?: Map<string, string>,
): void {
  const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
  speakersRecord.micDiarization = {
    outcome,
    ...(reason ? { reason } : {}),
    selfThreshold: threshold,
    farBelow: threshold - MIC_SELF_FAR_MARGIN,
    clusters: [...new Set(rawSegments.map(({ speaker }) => speaker))].map((id) => {
      const score = scores.get(id) ?? null;
      return {
        id,
        seconds: round(rawSegments.filter(({ speaker }) => speaker === id).reduce((sum, s) => sum + Math.max(0, s.end - s.start), 0), 1),
        selfScore: score === null ? null : round(score, 3),
        ...(labelByRaw?.has(id) ? { label: labelByRaw.get(id) } : {}),
      };
    }),
  } satisfies MicDiarizationRecord;
}

// Real-world failure (2026-11-05_17-14): the sys tap recorded ~40 audible
// chunks for a 50-minute call but whisper transcribed exactly one line and
// the diarizer found 0 speakers — the call app was playing to an output
// device other than the tapped default output, so the entire dialogue only
// existed on the mic channel and landed under "Me". That session is otherwise
// indistinguishable from a healthy one in the output, so surface it loudly:
// the warning, speakers.json, and — as the return value — a notice for the
// top of transcript.md.
export function warnSysChannelDead(
  session: Session,
  config: Config,
  entries: TranscriptEntry[],
  storedRecords: EntryRecord[],
  speakersRecord: Record<string, unknown>,
  warn: (msg: string) => void,
): string | null {
  if (session.mode !== "full") return null;

  const sysRecords = storedRecords.filter((r) => r.source === "sys");
  if (sysRecords.length < 10) return null;
  const audible = sysRecords.filter((r) => r.rmsDb >= config.sysRmsThresholdDb).length;
  if (audible < 5) return null;

  const textEntries = entries.filter((e) => e.source === "sys" && e.text).length;
  if (textEntries >= 3) return null;

  const message =
    `System audio channel was empty: ${sysRecords.length} chunks captured, ${audible} audible, ` +
    `but only ${textEntries} produced text. The call app is probably playing to a device other than the ` +
    `default output (the process tap follows the default output) — check the app's output device setting. ` +
    `Speech that reached only the microphone may be labelled "Me" or be missing.`;
  warn(message);
  speakersRecord.sysHealth = {
    chunks: sysRecords.length,
    audible,
    textEntries,
    note: "sys channel captured audio but produced almost no text — likely a non-default output device",
  };
  return message;
}

// Diarizes the mic channel. Historically this ran only when sys diarization
// found nobody — the signature of a call that never went through this Mac
// (e.g. a phone call on speaker): both the user and the other party land
// entirely on the mic channel, and without this step every mic entry defaults
// to "Me" (assembler.ts). Now it also runs when sys DID find speakers: the
// mic channel of a no-headset call carries the user's voice plus the remote
// party's bleed, and whole-chunk mic-echo attribution can't split the mixed
// chunks. mergeMicClustersWithSys folds mic clusters into the sys label space
// (self print -> "Me", bleed cluster -> the sys speaker it overlaps, anything
// else -> fresh "Speaker N"), so both channels share one numbering.
// Splits mic clusters into "Me" (matched against an isSelf-flagged registry
// voiceprint) vs. "Speaker N" (fresh labels registered cross-session like sys
// speakers, same cross-session registry). Uses the self voiceprint recorded by
// `meet speakers enroll-self`. Mutates
// `speakersRecord` in place with the same shape the sys path writes, so
// `meet rename` / `meet speakers suggest` work on mic-derived speakers for
// free. "Me" is claimed by evidence, not by default: a cluster is the user's
// when its cosine to the self print clears speakerMatchThreshold, and also
// when it lands within MIC_SELF_FAR_MARGIN under it while no cluster cleared
// the threshold. Anything clearly further away is another speaker — a silent
// user must not leave a whole conversation under "Me". Fails open: any error
// leaves entries unmodified, mirrors runDiarizationStep.
export async function runMicDiarizationStep(
  session: Session,
  config: Config,
  entries: TranscriptEntry[],
  sysSegments: DiarSegment[],
  sysCentroids: Map<string, number[]>,
  speakersRecord: Record<string, unknown>,
  warn: (msg: string) => void,
  log: (msg: string) => void,
  sensor?: PressureSensor,
  captureTiming?: CaptureTiming,
): Promise<MicDiarizationOutcome> {
  const none: MicDiarizationOutcome = { entries, micDiarSegments: [], labelOverrides: new Map() };

  if (!config.diarizationEnabled || !config.micDiarizationEnabled || !config.speakerRegistryEnabled) return none;

  const analysisBin = resolveAnalysisBin(config);
  if (!existsSync(analysisBin)) return none;

  let micFileCount = 0;
  try {
    const files = await readdir(session.sessionDir);
    micFileCount = files.filter((f) => chunkFileRegex("mic").test(f)).length;
  } catch {
    return none;
  }
  if (micFileCount === 0) return none;

  const backend: SpeakerBackend = "diarizer-manager";
  const threshold = config.speakerMatchThreshold;

  try {
    log("Mic diarization pass...");
    const { wavPath, offsets } = await concatMicChunks(session.sessionDir);
    try {
      if (config.gateHeavyPasses) {
        await throttleHold(config, makeDeadline(config.gateBudgetMs), "mic diarization pass", { sensor });
      }
      const { segments: rawSegments, embeddings: rawEmbeddings } = await runDiarizer(config, wavPath);
      if (rawSegments.length === 0) {
        recordMicDiarization(speakersRecord, "no-speech", undefined, rawSegments, new Map(), threshold);
        return none;
      }

      const rawIds = [...new Set(rawSegments.map((s) => s.speaker))];
      // Acquire before load (N7) — see applySpeakerRegistry's identical fix.
      const registryLocked = acquireRegistryLock(`finalize ${session.id}`);
      if (!registryLocked) {
        log("Registry busy (another speaker-registry write); skipping registry update");
        recordMicDiarization(speakersRecord, "skipped", "registry busy", rawSegments, new Map(), threshold);
        return none;
      }
      const registry = loadRegistry(config.speakerRegistryPath);

      const hasSelf = registry.speakers.some((s) => s.isSelf && s.backend === backend && !s.quarantined);
      if (!hasSelf) {
        warn('Mic diarization requires a self voiceprint. Run `meet speakers enroll-self`. Keeping mic labels as recorded.');
        recordMicDiarization(speakersRecord, "skipped", "no self voiceprint", rawSegments, new Map(), threshold);
        return none;
      }

      const scores = new Map(rawIds.map((rawId) => [rawId, selfScore(rawEmbeddings[rawId], registry, backend)] as const));
      const selfRawIds = new Set(rawIds.filter((rawId) => (scores.get(rawId) ?? -Infinity) >= threshold));
      const farRawIds = new Set(rawIds.filter((rawId) => {
        const score = scores.get(rawId) ?? null;
        return score !== null && score < threshold - MIC_SELF_FAR_MARGIN;
      }));

      if (rawIds.length === 1 && farRawIds.size === 0) {
        const emb = rawEmbeddings[rawIds[0]];
        const existing = emb ? matchSelf(emb, registry, threshold, backend) : null;
        if (existing) {
          existing.speaker.matchCount += 1;
          await saveRegistry(registry, config.speakerRegistryPath);
        }
        recordMicDiarization(speakersRecord, "me", undefined, rawSegments, scores, threshold);
        return none;
      }

      if (selfRawIds.size === 0 && farRawIds.size === 0) {
        warn('Mic channel has multiple voices but none matched the enrolled self voice, keeping all mic entries as "Me"');
        recordMicDiarization(speakersRecord, "me", undefined, rawSegments, scores, threshold);
        return none;
      }
      if (selfRawIds.size === 0) {
        // Nothing cleared the threshold: the voices left in the band under it
        // (and the ones that cannot be judged) stay "Me", the rest are speakers.
        for (const rawId of rawIds) if (!farRawIds.has(rawId)) selfRawIds.add(rawId);
        warn(
          `Mic channel has ${rawIds.length} voice${rawIds.length === 1 ? "" : "s"} but none matched the enrolled self voice: ` +
          `${farRawIds.size} clearly unlike it labelled as speakers, ${selfRawIds.size} kept as "Me"`,
        );
      }

      // Relabel: self ids -> "Me"; bleed clusters adopt the sys speaker they
      // voice-match or time-overlap; anything else gets a fresh "Speaker N"
      // continuing after the sys numbering (mergeMicClustersWithSys doc for
      // the decision order).
      const sysOffsets = await computeChunkOffsets(session.sessionDir, "sys").catch(() => new Map<number, ChunkOffset>());
      const merge = mergeMicClustersWithSys({
        segments: rawSegments,
        embeddings: rawEmbeddings,
        micOffsets: offsets,
        sysOffsets,
        session,
        captureTiming: captureTiming ?? await readCaptureTiming(session.sessionDir),
        sysSegments,
        sysCentroids,
        selfRawIds,
        voiceThreshold: threshold,
      });
      const rawToLabel = merge.labelByRaw;
      recordMicDiarization(speakersRecord, "split", undefined, rawSegments, scores, threshold, rawToLabel);
      const relabeledSegments: DiarSegment[] = rawSegments.map((s) => ({ ...s, speaker: rawToLabel.get(s.speaker)! }));
      let micEntries = assignLabeledSpeakers(entries, relabeledSegments, offsets, config.diarizationMinOverlap);

      // Cross-session registry naming for the FRESH mic clusters only.
      // Adopted labels were already matched/registered by the sys pass with
      // clean embeddings — re-running them here with bleed-degraded mic
      // centroids would double-update (or duplicate) the same global voice.
      // Self entries stay excluded from the matching pool (defense in depth).
      const selfRegistryIds = new Set(registry.speakers.filter((s) => s.isSelf).map((s) => s.id));
      const otherEmbeddingsByLabel = new Map<string, number[]>();
      for (const rawId of rawIds) {
        if (selfRawIds.has(rawId)) continue;
        const emb = rawEmbeddings[rawId];
        const label = rawToLabel.get(rawId);
        if (label && merge.freshLabels.has(label) && Array.isArray(emb) && emb.length > 0) otherEmbeddingsByLabel.set(label, emb);
      }

      let labelOverrides = new Map<string, string>();
      if (otherEmbeddingsByLabel.size > 0) {
        const applied = applyRegistryToSpeakers(
          otherEmbeddingsByLabel, session.id, registry, threshold, backend, () => new Date(), selfRegistryIds,
        );
        labelOverrides = applied.labelOverrides;
        await appendMatchesLog(matchesLogPath(config.speakerRegistryPath), applied.matches).catch(() => {});

        if (labelOverrides.size > 0) {
          micEntries = micEntries.map((e) =>
            e.source === "mic" && e.speaker && labelOverrides.has(e.speaker)
              ? { ...e, speaker: labelOverrides.get(e.speaker)! }
              : e,
          );
          const speakerNames: Record<string, string> = {};
          for (const [label, name] of labelOverrides) speakerNames[label] = name;
          const existingNames = (speakersRecord.speakerNames as Record<string, string> | undefined) ?? {};
          speakersRecord.speakerNames = { ...existingNames, ...speakerNames };
        }

        const speakerRegistryRecord: Record<string, { globalSpeakerId: string; matchedName: string | null; score: number }> = {};
        for (const [label, meta] of applied.speakerMeta) {
          speakerRegistryRecord[label] = { globalSpeakerId: meta.globalSpeakerId, matchedName: meta.matchedName, score: meta.score };
        }
        // Merge over the sys pass's record — both channels write the same
        // field, and an overwrite here would drop the sys speakers' entries.
        const existingRegistryRecord = (speakersRecord.speakerRegistry as
          | Record<string, { globalSpeakerId: string; matchedName: string | null; score: number }>
          | undefined) ?? {};
        speakersRecord.speakerRegistry = { ...existingRegistryRecord, ...speakerRegistryRecord };
      }

      await saveRegistry(registry, config.speakerRegistryPath);

      // Same shape runDiarizationStep writes for sys, so meet rename / meet
      // speakers suggest work uniformly regardless of which channel split.
      // When sys already recorded speakers, its diarization/segments records
      // stand — mic segments append to them (mic-echo.ts appends the same way,
      // and consumers already tolerate the mixed sys/mic timelines).
      const sysFoundSpeakers = sysSegments.length > 0;
      if (!sysFoundSpeakers) {
        speakersRecord.diarization = { ok: true, speakerCount: rawToLabel.size };
        speakersRecord.segments = relabeledSegments;
      } else {
        const recordedSegments = speakersRecord.segments as DiarSegment[] | undefined;
        speakersRecord.segments = Array.isArray(recordedSegments)
          ? [...recordedSegments, ...relabeledSegments]
          : relabeledSegments;
      }
      // Merge with (not replace) sys diarization's entryAssignments — both run
      // in the same finalize pass, and each covers only its own channel. Keying
      // by chunkIndex alone previously let a mic assignment overwrite a sys
      // assignment at the same index (or vice versa) since every chunk has
      // both a mic-N and sys-N entry; `source` now disambiguates them.
      const existingAssignments = (speakersRecord.entryAssignments as
        | Array<{ source?: "mic" | "sys"; chunkIndex: number; speaker: string | null }>
        | undefined) ?? [];
      const micAssignments = micEntries
        .filter((e) => e.source === "mic")
        .map((e) => ({ source: e.source, chunkIndex: e.chunkIndex, speaker: e.speaker ?? null }));
      speakersRecord.entryAssignments = [
        ...existingAssignments.filter((a) => a.source !== "mic"),
        ...micAssignments,
      ];

      return { entries: micEntries, micDiarSegments: relabeledSegments, labelOverrides };
    } finally {
      releaseRegistryLock();
      await cleanupMicConcat(session.sessionDir);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`Mic diarization failed: ${message}, keeping Me labels`);
    return none;
  }
}

// The mic split relabelled a cluster to another speaker: by voice its entries
// are bleed, so the short-reply leeway of the final pass no longer applies
// (filters.ts keeps a short copy that merely sits inside a longer system
// utterance, because it may be the user answering). Echo attribution used to
// make that call and is skipped after a split — without this, the copy stays
// as a duplicate "Speaker N" line. Only relabelled, timed mic entries are
// judged; "Me", "Unknown" and unstimed ones pass through.
export function dropSplitMicEcho(
  entries: TranscriptEntry[],
  session: Pick<Session, "startedAt" | "chunkDurationSeconds">,
  captureTiming: CaptureTiming,
  coverageThreshold: number,
): { entries: TranscriptEntry[]; dropped: number } {
  const sysByIndex = new Map<number, WhisperSegment[]>();
  for (const entry of entries) {
    if (entry.source !== "sys" || !entry.chunkSpan) continue;
    const segments = sysByIndex.get(entry.chunkIndex) ?? [];
    segments.push({ ...entry.chunkSpan, text: entry.text });
    sysByIndex.set(entry.chunkIndex, segments);
  }
  const project: SpeechProjection = (source, index, segment) => (
    projectSpeechToCaptureTime(session, captureTiming, source, index, segment)
  );
  const hasSysEcho = timedEchoMatcher(sysByIndex, "sys", project, coverageThreshold, { shortCopies: "contained" });

  let dropped = 0;
  const kept = entries.filter((entry) => {
    if (entry.source !== "mic" || !entry.chunkSpan || !entry.speaker || entry.speaker === "Me" || entry.speaker === "Unknown") return true;
    if (!hasSysEcho(entry.chunkIndex, { ...entry.chunkSpan, text: entry.text })) return true;
    dropped++;
    return false;
  });
  return { entries: dropped === 0 ? entries : kept, dropped };
}

// Re-diarizes sys-concat.wav with the offline VBx pipeline for a measured A/B
// against the primary online result, writing diarization-ab-report.json (S2).
// Runs while sys-concat.wav is still on disk (caller cleans it up right after
// this returns). Fails open: any error just skips the report — the primary
// diarization already landed in speakersRecord and is unaffected.
async function runDiarizationAbStep(
  session: Session,
  config: Config,
  wavPath: string,
  primarySegments: DiarSegment[],
  rawPrimarySegments: DiarSegment[],
  rawPrimaryEmbeddings: Record<string, number[]>,
  warn: (msg: string) => void,
  log: (msg: string) => void,
  sensor?: PressureSensor,
): Promise<void> {
  try {
    log("Diarization A/B pass...");
    const primaryEmbeddingsByLabel = buildEmbeddingsByLabel(rawPrimarySegments, rawPrimaryEmbeddings);
    const report = await runDiarizationAbPass(config, wavPath, primarySegments, primaryEmbeddingsByLabel, sensor);
    const outputDir = dirname(session.outputFile);
    await writeAtomic(join(outputDir, "diarization-ab-report.json"), JSON.stringify(report, null, 2)).catch(() => {});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`Diarization A/B pass failed: ${message}, primary diarization unaffected`);
  }
}

// Re-transcribes the session with Parakeet for a side-by-side quality/speed
// comparison (F3). Fails open: any error just skips the A/B artifacts —
// transcript.md was already written and is unaffected.
async function runParakeetComparisonStep(
  session: Session,
  config: Config,
  outputDir: string,
  speakersRecord: Record<string, unknown>,
  whisperWallMs: number,
  warn: (msg: string) => void,
  log: (msg: string) => void,
  progressWriter: ReturnType<typeof createDebouncedProgressWriter>,
): Promise<void> {
  const analysisBin = resolveAnalysisBin(config);
  if (!existsSync(analysisBin)) return;

  try {
    log("Parakeet A/B pass...");
    await progressWriter.update(makeProgress("ab", 0, 0));

    // Keyed by "${source}-${chunkIndex}" — every chunk has both a mic-N and
    // sys-N entry, and keying by chunkIndex alone let a mic assignment
    // overwrite the sys assignment at the same index (or vice versa).
    const speakerByChunk = new Map<string, string>();
    const entryAssignments = speakersRecord.entryAssignments as
      | Array<{ source?: "mic" | "sys"; chunkIndex: number; speaker: string | null }>
      | undefined;
    const labelsByChunk = new Map<string, Set<string | null>>();
    for (const assignment of entryAssignments ?? []) {
      const key = `${assignment.source ?? "sys"}-${assignment.chunkIndex}`;
      const labels = labelsByChunk.get(key) ?? new Set();
      labels.add(assignment.speaker);
      labelsByChunk.set(key, labels);
    }
    for (const [key, labels] of labelsByChunk) {
      if (labels.size > 1) speakerByChunk.set(key, "Unknown");
      else for (const label of labels) {
        if (label) speakerByChunk.set(key, label);
      }
    }

    const result = await runParakeetPass(session, config, speakerByChunk, (done, total) => {
      progressWriter.update(makeProgress("ab", done, total));
      log(`Parakeet A/B pass: ${done}/${total} chunks`);
    });

    if (result.failedChunks > 0) {
      warn(`Parakeet A/B pass: ${result.failedChunks}/${result.chunks} chunks failed to transcribe`);
    }

    const parakeetPath = session.outputFile.replace(/transcript\.md$/, "transcript.parakeet.md");
    const entries = applyCaptureTiming(result.entries, session, await readCaptureTiming(session.sessionDir));
    await rewriteMarkdown(parakeetPath, `${session.title} — Parakeet A/B`, session.startedAt, entries);

    const abReport = {
      date: new Date().toISOString(),
      chunks: result.chunks,
      whisper: { model: config.finalModelPath.replace(/^.*\//, ""), wallMs: whisperWallMs },
      parakeet: { model: "FluidInference/parakeet-tdt-0.6b-v3-coreml", wallMs: result.wallMs },
      notes: "compare transcript.md vs transcript.parakeet.md",
    };
    await writeAtomic(join(outputDir, "ab-report.json"), JSON.stringify(abReport, null, 2)).catch(() => {});
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`Parakeet A/B pass failed: ${message}, main transcript unaffected`);
  }
}

export async function finalizeSession(
  sessionDir: string,
  options: FinalizeOptions,
): Promise<FinalizeResult> {
  const sessionPath = join(sessionDir, "session.json");
  if (!existsSync(sessionPath)) {
    throw new Error(`No session found: ${sessionDir}`);
  }

  const session: Session = JSON.parse(await readFile(sessionPath, "utf-8"));
  const config = loadConfig();

  if (session.status === "done") {
    return { session, entries: [], warnings: ["Session already finalized"] };
  }

  if (!acquireFinalizerLock(sessionDir)) {
    throw new Error("Finalizer already running for this session");
  }

  const log = options.onProgress ?? (() => {});
  const warnings: string[] = [];
  const warn = (msg: string) => { warnings.push(msg); log(msg); };
  const progressWriter = createDebouncedProgressWriter(session);

  try {
    session.status = "finalizing";
    await progressWriter.update(makeProgress("stopping", 0, 0));

    const pipeline = new Pipeline(session);

    const liveResults = new Map<string, string>();
    pipeline.setTranscribeCallback((source, index, text) => {
      const key = `${source}-${String(index).padStart(3, "0")}`;
      liveResults.set(key, text);
    });

    const finalModelPath = resolveModelPath(config, "final");
    const willRunFinalPass = config.finalRetranscribe && existsSync(finalModelPath);

    if (willRunFinalPass) {
      // The final pass re-transcribes every chunk with the higher-quality model,
      // so draining pending chunks with the live model first would just double
      // the whisper-cli runs for no benefit.
      await pipeline.close();
    } else {
      const liveBeforeChunk = options.pauseForActiveRecording
        ? async () => { await waitForInactiveRecording(session, "live", progressWriter, log); }
        : undefined;

      await pipeline.stop(async (progress) => {
        await progressWriter.update(makeProgress("live", progress.done, progress.total));
        log(`Live pass: ${progress.done}/${progress.total}`);
      }, liveBeforeChunk);
    }

    const refreshedSession: Session = JSON.parse(await readFile(sessionPath, "utf-8"));
    session.processedChunks = refreshedSession.processedChunks;
    session.tags = refreshedSession.tags ?? session.tags;

    for (const [k, v] of pipeline.getResults()) {
      liveResults.set(k, v);
    }

    if (config.keepLiveTranscript) {
      try { await copyLiveTranscript(session.outputFile); } catch {}
    }

    // Load stored entries from entries.jsonl (more reliable than parsing markdown)
    const storedRecords = await readEntryRecords(sessionDir);
    const storedRmsMap = new Map(storedRecords.map((r) => [`${r.source}-${String(r.index).padStart(3, "0")}`, r.rmsDb]));

    const captureTiming = await readCaptureTiming(sessionDir);
    const finalEntriesPath = join(sessionDir, "final-entries.json");
    const droppedEchoKeys = new Set<string>();
    let fallbackEntries: TranscriptEntry[];
    try {
      // A capture-clock timestamp cannot be inverted into a chunk index after
      // a pause. Keep the explicit indices for retries in the session folder.
      const saved = JSON.parse(await readFile(finalEntriesPath, "utf-8"));
      fallbackEntries = Array.isArray(saved) ? saved : saved?.entries;
      if (!Array.isArray(fallbackEntries)) throw new Error("Invalid final entries");
      if (Array.isArray(saved.droppedEchoKeys)) {
        for (const key of saved.droppedEchoKeys) {
          if (typeof key === "string" && /^(mic|sys)-\d{3,}$/.test(key)) droppedEchoKeys.add(key);
        }
      }
    } catch {
      const existing = await readFile(session.outputFile, "utf-8").catch(() => "");
      fallbackEntries = parseTranscriptEntries(existing, session);
    }

    let entries: TranscriptEntry[];

    // Base results merge entries.jsonl (survives even chunks this process never
    // touched), the transcript.md fallback, and this run's own live drain.
    const baseResults = buildBaseResults(storedRecords, fallbackEntries, liveResults);
    // The live store can still contain text a prior finalization removed as echo.
    for (const key of droppedEchoKeys) baseResults.delete(key);
    // P3 (§7 row 6): JSONL records whose chunk never made it into
    // processedChunks (crash between the entries.jsonl append and the
    // session.json write) must still surface — previously entriesFromSession
    // only iterated processedChunks, dropping those chunks entirely.
    const sessionEntries = mergeRecoveryEntries(
      entriesFromSession(session, baseResults, storedRecords.map((r) => ({ source: r.source, index: r.index }))),
      fallbackEntries,
      baseResults,
    );
    // Non-silent candidate entries from stored+live text — used both as the
    // fallback when the final pass is unavailable/fails, and as the safety-net
    // comparison below (previously compared only against markdown, which is
    // empty whenever entries.jsonl exists).
    const recoveredSources = await readRecoveredSources(session.outputFile);
    const baseEntries = await filterStoredEntriesByAudio(sessionEntries, storedRmsMap, session, config, recoveredSources);

    const fallbackAudioEntries = async (): Promise<TranscriptEntry[]> => {
      if (baseEntries.length > 0) return baseEntries;
      if (fallbackEntries.length > 0) return filterEntriesByAudio(fallbackEntries, session, config);
      return [];
    };

    let finalPassLocked = false;
    let finalPassWallMs = 0;
    let echoCorrelatedMicIndices: Set<number> | null = null;
    let finalPassCompletedKeys = new Set<string>();
    let finalPassFailedKeys = new Set<string>();
    let emptyFallbackKeys = new Set<string>();
    let finalPassError: string | null = null;
    try {
      if (config.finalRetranscribe) {
        if (!existsSync(finalModelPath)) {
          warn(`Final model not found: ${finalModelPath}, using live transcript`);
          entries = await fallbackAudioEntries();
        } else {
          // Wait for global final-pass slot (only one big-model pass at a time)
          await waitForGlobalFinalPassSlot(sessionDir, session, progressWriter, log);
          finalPassLocked = true;

          try {
            log(`Final high-quality pass (${config.finalModelPath.replace(/^.*\//, "")})...`);

            const beforeChunk = options.pauseForActiveRecording
              ? async () => { await waitForInactiveRecording(session, "final", progressWriter, log); }
              : undefined;

            const finalPassStartedAt = Date.now();
            const finalPassResult = await runFinalPass(session, config, (done, total) => {
              progressWriter.update(makeProgress("final", done, total));
              log(`Final pass: ${done}/${total} chunks`);
            }, sessionEntries, beforeChunk, undefined, captureTiming);
            entries = finalPassResult.entries;
            // A new decode may contain speech the prior run missed.
            for (const entry of entries) droppedEchoKeys.delete(`${entry.source}-${String(entry.chunkIndex).padStart(3, "0")}`);
            for (const key of finalPassResult.droppedEchoKeys) droppedEchoKeys.add(key);
            echoCorrelatedMicIndices = finalPassResult.echoCorrelatedMicIndices;
            finalPassCompletedKeys = finalPassResult.completedKeys;
            finalPassFailedKeys = finalPassResult.failedKeys;
            emptyFallbackKeys = finalPassResult.emptyFallbackKeys;
            finalPassWallMs = Date.now() - finalPassStartedAt;
          } catch (err) {
            finalPassError = err instanceof Error ? err.message : String(err);
            warn(`Final pass failed: ${finalPassError}, using live transcript`);
            entries = await fallbackAudioEntries();
          }
        }
      } else {
        entries = await fallbackAudioEntries();
      }

      await progressWriter.update(makeProgress("write", entries.length, entries.length));
      await progressWriter.forceFlush();

      // Safety net runs even when the final pass returned zero entries (total
      // failure) — previously scoped inside `if (entries.length > 0)`, so the
      // worst case it exists to catch was exactly the one case it never ran for,
      // and a total final-pass failure fell straight through to WAV cleanup.
      //
      // Per-key, not by count (N2): a whole-pass count comparison both threw
      // away the entire high-quality transcript for a single chunk the final
      // model *successfully* transcribed to empty text (a real, intentional
      // loss — different decode thresholds than the live pass, types.ts), and
      // could hide genuine losses when undrained live-only chunks inflated the
      // final count past the base count. Restore only the base entries that
      // are actually missing and weren't an intentional drop or an empty
      // final-pass verdict.
      const finalKeys = new Set(entries.map((e) => `${e.source}-${String(e.chunkIndex).padStart(3, "0")}`));
      const restoredEntries: TranscriptEntry[] = [];
      for (const e of baseEntries) {
        const key = `${e.source}-${String(e.chunkIndex).padStart(3, "0")}`;
        if (finalKeys.has(key)) continue;
        if (droppedEchoKeys.has(key)) continue;
        if (finalPassCompletedKeys.has(key)) continue;
        restoredEntries.push(e);
      }
      if (restoredEntries.length > 0) {
        warn(`Final pass is missing ${restoredEntries.length} entries present in the live/stored transcript (not echo-filtered, not an empty final-pass verdict); restoring from base`);
        entries = [...entries, ...restoredEntries].sort(compareRecordedEntries);
      }

      if (entries.length > 0) {
        await progressWriter.update(makeProgress("diarize", 0, 0));

        // Diarization can read/modify/save the cross-session speaker registry
        // (applySpeakerRegistry) even when the final pass never ran (disabled,
        // or model missing) — that path previously skipped the global lock
        // entirely, letting a concurrent finalizer or `meet rename`/`forget`
        // race the same registry file.
        if (!finalPassLocked) {
          await waitForGlobalFinalPassSlot(sessionDir, session, progressWriter, log);
          finalPassLocked = true;
        }

        const { entries: diarizedEntries, segments, speakersRecord, labelOverrides, embeddingsByLabel } = await runDiarizationStep(session, config, entries, warn, log);
        entries = diarizedEntries;

        const micOutcome = await runMicDiarizationStep(session, config, entries, segments, embeddingsByLabel, speakersRecord, warn, log, undefined, captureTiming);
        entries = micOutcome.entries;

        if (micOutcome.micDiarSegments.length > 0) {
          const afterEcho = dropSplitMicEcho(entries, session, captureTiming, config.micEchoCoverageThreshold);
          entries = afterEcho.entries;
          if (afterEcho.dropped > 0) {
            const record = speakersRecord.micDiarization as MicDiarizationRecord | undefined;
            if (record) record.echoDropped = afterEcho.dropped;
            log(`Mic split: dropped ${afterEcho.dropped} relabelled mic ${afterEcho.dropped === 1 ? "entry" : "entries"} as echo of system speech`);
          }
        }

        // Mic-channel echo attribution: no-headset calls leak the remote party
        // into the mic where P1/P2 text/echoFraction filtering can miss it.
        // Voice-matches the surviving mic utterances against the sys speakers
        // and drops covered echoes or relabels them into the same
        // "Speaker N" space. No-ops unless sys diarization found speakers.
        // Skipped when mic diarization just split the channel — its segment-
        // level labels already cover those chunks, and a second attribution
        // pass over the same entries would double-act on them.
        const echoOutcome = micOutcome.micDiarSegments.length > 0
          ? { entries, micSegments: [], relabeled: 0, dropped: 0, attributedKeys: new Set<string>() }
          : await runMicEchoAttributionStep(
            session, config, entries, embeddingsByLabel, labelOverrides,
            echoCorrelatedMicIndices, storedRmsMap, speakersRecord, warn, log,
            droppedEchoKeys, captureTiming,
          );
        entries = echoOutcome.entries;

        const sysChannelNotice = warnSysChannelDead(session, config, entries, storedRecords, speakersRecord, warn);

        const talkTimeDiarSegments = micOutcome.micDiarSegments.length > 0
          ? [...segments, ...micOutcome.micDiarSegments]
          : echoOutcome.micSegments.length > 0
            ? [...segments, ...echoOutcome.micSegments]
            : segments;
        // Either mic pass segmenting the channel means diarSegments already
        // accounts for every audible mic span — the chunk-count fallback in
        // computeTalkTime must then be skipped or it double-counts relabeled
        // (still source:"mic") keys toward "Me" (see deriveMicSegmented).
        const micSegmented = deriveMicSegmented(
          micOutcome.micDiarSegments.length,
          echoOutcome.micSegments.length,
          echoOutcome.attributedKeys.size,
        );
        const mergedLabelOverrides = new Map([...labelOverrides, ...micOutcome.labelOverrides]);

        const talkTime = applyLabelOverridesToTalkTime(
          computeTalkTime({
            entryRecords: storedRecords,
            // Chunks the final pass transcribed but the live queue never
            // recorded (the default q/Ctrl-C/auto-stop paths drain via
            // pipeline.close(), not stop()) have no entries.jsonl record —
            // without this their text still proves they were audible, and
            // talk time would be undercounted on essentially every
            // default-quit session.
            textChunkKeys: new Set(entries.map((e) => `${e.source}-${String(e.chunkIndex).padStart(3, "0")}`)),
            chunkDurationSeconds: session.chunkDurationSeconds,
            micRmsThresholdDb: config.micRmsThresholdDb,
            sysRmsThresholdDb: config.sysRmsThresholdDb,
            diarSegments: talkTimeDiarSegments,
            micSegmented,
            droppedEchoKeys,
          }),
          mergedLabelOverrides,
        );
        speakersRecord.talkTime = talkTime;

        const outputDir = dirname(session.outputFile);
        // The meeting's output folder can be missing at this point (retitle
        // race, manual deletion — N4): nothing else recreates it, so the
        // first write below (writeAtomic's tmp-then-rename) throws ENOENT and
        // finalize fails every retry the same way even though the audio is
        // intact.
        await mkdir(outputDir, { recursive: true });
        await writeAtomic(join(outputDir, "speakers.json"), JSON.stringify(speakersRecord, null, 2)).catch((err) => {
          // P3 (§7 row 10): a silently swallowed write here hid rename/suggest
          // breakage (rename validates against speakers.json) — surface it.
          warn(`speakers.json write failed: ${err instanceof Error ? err.message : String(err)}`);
        });

        entries = applyCaptureTiming(mergeAdjacentSegments(entries), session, captureTiming);
        if (captureTiming.size > 0 || droppedEchoKeys.size > 0 || entries.some((entry) => entry.chunkSpan)) {
          await writeAtomic(finalEntriesPath, JSON.stringify({ entries, droppedEchoKeys: [...droppedEchoKeys] }));
        }
        await rewriteMarkdown(session.outputFile, session.title, session.startedAt, entries, talkTime, sysChannelNotice);

        // Fire-and-forget: the notice is already in the transcript, and a
        // failed osascript must not fail the finalize. Timely where the log
        // line is not — the missetting otherwise ruins every following call.
        if (sysChannelNotice && config.sysChannelNotify) {
          void sendPlainNotification(
            "meet — system audio channel was empty",
            "Other participants may be labelled \"Me\" or missing. Check the call app's output device setting.",
            config.attentionSound,
          ).catch(() => {});
        }

        // Post-finalize note: stamp summary.md (if present) so the reader knows
        // the draft used live Me/Others labels while transcript.md got Speaker N.
        await appendPostFinalizeNote(session);

        if (config.parakeetComparePass) {
          await runParakeetComparisonStep(session, config, outputDir, speakersRecord, finalPassWallMs, warn, log, progressWriter);
        }

        if (config.opencodeIndexPass) {
          try {
            log("Generating index (opencode)...");
            const indexMarkdown = await runOpencodeIndex(config, session.outputFile, session.title);
            await writeAtomic(join(outputDir, "index.md"), indexMarkdown);
          } catch (err) {
            warn(`Index generation failed: ${err instanceof Error ? err.message : String(err)}, transcript unaffected`);
          }
        }
      }
    } finally {
      if (finalPassLocked) {
        releaseGlobalFinalPassLock();
      }
    }

    // Cancel any still-pending debounced progress flush before the terminal
    // session write so a late progress update cannot overwrite the final status.
    await progressWriter.dispose();

    // Only explicit failures and WAVs with no success record are unrecovered.
    // A successful Whisper call may clean to empty text, so missing markdown
    // alone is not evidence of a failed transcription.
    const recoveredKeys = new Set(entries.map((e) => `${e.source}-${String(e.chunkIndex).padStart(3, "0")}`));
    const successfulKeys = new Set([
      ...session.processedChunks
        .filter((chunk) => chunk.status === "done")
        .map((chunk) => `${chunk.source}-${String(chunk.index).padStart(3, "0")}`),
      ...finalPassCompletedKeys,
    ]);
    const unrecoveredKeys: string[] = [];
    const considerKey = async (source: "mic" | "sys", key: string, wavFile: string): Promise<void> => {
      if (recoveredKeys.has(key) || droppedEchoKeys.has(key) || unrecoveredKeys.includes(key)) return;
      const wavPath = join(sessionDir, wavFile);
      if (!existsSync(wavPath)) return;
      const analysis = await analyzeWavFileWithSamples(wavPath);
      // P2-2: a WAV whose contents cannot be read is unrecovered — it is
      // never evidence of silence (the old re-read-with-same-broken-analyzer
      // path concluded "below threshold" and deleted the session).
      if (!analysis.ok) {
        unrecoveredKeys.push(key);
        return;
      }
      if (passesSilenceGate(analysis.metrics.rmsDb, source, config, analysis.samples)) unrecoveredKeys.push(key);
    };
    for (const chunk of session.processedChunks) {
      if (chunk.status !== "failed") continue;
      const key = `${chunk.source}-${String(chunk.index).padStart(3, "0")}`;
      if (!finalPassCompletedKeys.has(key)) await considerKey(chunk.source, key, chunk.wav);
    }
    for (const key of finalPassFailedKeys) {
      // Older live sessions could mark a short utterance done without decoding it.
      const [source] = key.split("-");
      if (source !== "mic" && source !== "sys") continue;
      await considerKey(source, key, `${key}.wav`);
    }
    try {
      const files = await readdir(sessionDir);
      for (const f of files) {
        const m = /^(mic|sys)-(\d+)\.wav$/.exec(f);
        if (!m) continue;
        const key = `${m[1]}-${m[2].padStart(3, "0")}`;
        if (successfulKeys.has(key)) continue;
        await considerKey(m[1] as "mic" | "sys", key, f);
      }
    } catch {}

    const retainedFallbackKeys = [...emptyFallbackKeys].filter((key) => recoveredKeys.has(key)).sort();
    const retainedFailureKeys = [...finalPassFailedKeys].filter((key) => recoveredKeys.has(key)).sort();
    const retryReasons: string[] = [];
    if (finalPassError !== null) {
      retryReasons.push(`final pass interrupted: ${finalPassError}`);
    }
    if (unrecoveredKeys.length > 0) {
      const audio = config.silenceGate ? "audible audio" : "audio";
      retryReasons.push(`unrecovered ${audio} in chunks: ${unrecoveredKeys.sort().join(", ")}`);
    }
    if (retainedFallbackKeys.length > 0) {
      retryReasons.push(`empty final transcription, kept live text for chunks: ${retainedFallbackKeys.join(", ")}`);
    }
    if (retainedFailureKeys.length > 0) {
      retryReasons.push(`final transcription failed, kept live text for chunks: ${retainedFailureKeys.join(", ")}`);
    }

    const needsRetry = retryReasons.length > 0;
    session.status = needsRetry ? "error" : "done";
    session.lastError = needsRetry ? retryReasons.join(". ") : null;
    session.finalize = makeProgress(session.status, entries.length, entries.length, session.lastError);
    await writeAtomic(join(sessionDir, "session.json"), JSON.stringify(session, null, 2));

    if (needsRetry) {
      warn(`Preserving ${sessionDir}: ${session.lastError}`);
    } else {
      await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
    }

    log(needsRetry ? `Retry needed: ${sessionDir}` : `Done: ${session.outputFile}`);
    log(`Transcribed ${entries.length} segments`);

    return { session, entries, warnings };
  } catch (err) {
    // Same rationale as the success path's dispose() above — an exception
    // raised before that point means this is the first chance to cancel a
    // pending flush, and it must happen before the error write below.
    await progressWriter.dispose();
    session.status = "error";
    session.lastError = err instanceof Error ? err.message : String(err);
    session.finalize = makeProgress("error", 0, 0, session.lastError);
    await writeAtomic(join(sessionDir, "session.json"), JSON.stringify(session, null, 2)).catch(() => {});
    throw err;
  } finally {
    releaseFinalizerLock(sessionDir);
  }
}
