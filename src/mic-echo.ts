import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Config, Session, TranscriptEntry } from "./types.js";
import type { ChunkOffset, DiarSegment } from "./diarization.js";
import { cleanupMicConcat, concatMicChunks } from "./diarization.js";
import { runEmbedder } from "./live-speakers.js";
import {
  AMBIGUITY_MARGIN,
  cosineSimilarity,
  isValidEmbedding,
  loadRegistry,
  matchSelf,
  type SpeakerBackend,
  type SpeakerRegistry,
} from "./speaker-registry.js";
import { coverageRatio, isDuplicate, timedEchoMatcher, tokenize } from "./filters.js";
import { projectSpeechToCaptureTime, readCaptureTiming, type CaptureTiming } from "./capture-timing.js";
import { analyzeWavFileWithSamples, makeWavHeader } from "./audio-metrics.js";
import type { WhisperSegment } from "./whisper-segments.js";

// Voice attribution is read-only against the registry. The system channel
// already updates speaker centroids from cleaner audio.
const BACKEND: SpeakerBackend = "diarizer-manager";

// Chunk-level voiceprints compared against single-speaker centroids are
// degraded by the speaker -> room -> mic path, so the bar sits below
// speakerMatchThreshold (0.75) — same rationale as liveSpeakerMatchThreshold.
// AMBIGUITY_MARGIN is the exported one from speaker-registry (same 0.05, same
// top-2 gap guard) — this path is read-only, so it shares the single tuning
// knob instead of a private twin.

const EMPTY_REGISTRY: SpeakerRegistry = { version: 1, speakers: [] };

export interface MicEchoDecision {
  kind: "self" | "keep" | "remote";
  // Canonical "Speaker N" label, set only when kind === "remote".
  label?: string;
  score: number | null;
  runnerUp: number | null;
}

// Pure per-chunk decision: is this mic chunk the user ("self"/"keep") or a
// leaked remote speaker ("remote")? Self prints are checked first and win —
// the enrolled print was captured from clean mic audio and never carries a
// display name, so it can only describe the user.
export function attributeMicChunk(
  embedding: number[],
  speakerEmbeddings: Map<string, number[]>,
  registry: SpeakerRegistry,
  selfThreshold: number,
  matchThreshold: number,
): MicEchoDecision {
  const keep = (score: number | null, runnerUp: number | null): MicEchoDecision =>
    ({ kind: "keep", score, runnerUp });

  if (speakerEmbeddings.size === 0 || !isValidEmbedding(embedding)) return keep(null, null);

  if (matchSelf(embedding, registry, selfThreshold, BACKEND)) {
    return { kind: "self", score: null, runnerUp: null };
  }

  const ranked = [...speakerEmbeddings.entries()]
    .filter(([, centroid]) => isValidEmbedding(centroid))
    .map(([label, centroid]) => ({ label, score: cosineSimilarity(embedding, centroid) }))
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, undefined, { numeric: true }));

  const best = ranked[0];
  if (!best) return keep(null, null);
  const second = ranked[1] ?? null;

  if (best.score < matchThreshold) return keep(best.score, second?.score ?? null);
  // Too close to call between two remote voices -> keep "Me". A wrong relabel
  // is worse than a missed one (mirrors the live labeler's guard).
  if (second && best.score - second.score < AMBIGUITY_MARGIN) {
    return keep(best.score, second.score);
  }
  return { kind: "remote", label: best.label, score: best.score, runnerUp: second?.score ?? null };
}

// "Did the sys channel already transcribe this content?" Reuses the P1
// filters' signals at the same thresholds: an exact/Jaccard duplicate against
// the same-index sys text, or the mic tokens covered by the sys
// {N-1,N,N+1} neighbourhood. If yes, the mic copy adds nothing — drop it;
// otherwise the mic text is the only copy of that utterance — relabel it.
export function hasSysCounterpart(
  micText: string,
  chunkIndex: number,
  sysTextByIndex: Map<number, string>,
  coverageThreshold: number,
): boolean {
  const sameIndex = sysTextByIndex.get(chunkIndex);
  if (sameIndex && isDuplicate(micText, sameIndex)) return true;

  const neighbourhood = new Set<string>();
  for (const n of [chunkIndex - 1, chunkIndex, chunkIndex + 1]) {
    const text = sysTextByIndex.get(n);
    if (text) for (const token of tokenize(text)) neighbourhood.add(token);
  }
  return coverageRatio(tokenize(micText), neighbourhood) >= coverageThreshold;
}

async function embedMicEntry(config: Config, wavPath: string, span: TranscriptEntry["chunkSpan"]): Promise<number[]> {
  if (!span) return runEmbedder(config, wavPath);

  const analysis = await analyzeWavFileWithSamples(wavPath);
  if (!analysis.ok) throw new Error("Unable to read mic WAV");
  const sampleRate = 16000;
  const from = Math.floor(span.fromMs * sampleRate / 1000);
  const to = Math.ceil(span.toMs * sampleRate / 1000);
  const samples = analysis.samples.subarray(from, to);
  if (samples.length === 0) return [];

  const clipDir = await mkdtemp(join(dirname(wavPath), "mic-echo-"));
  try {
    const clip = join(clipDir, basename(wavPath));
    const pcm = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
    await writeFile(clip, Buffer.concat([makeWavHeader(pcm.length, sampleRate, 1, 16), pcm]));
    return await runEmbedder(config, clip);
  } finally {
    await rm(clipDir, { recursive: true, force: true }).catch(() => {});
  }
}

export interface MicEchoAttributionOutcome {
  entries: TranscriptEntry[];
  // Mic-concat-timeline segments for the Talk Time footer; empty unless at
  // least one chunk was attributed. Attributed chunks land under their
  // matched "Speaker N" (canonical — applyLabelOverridesToTalkTime patches
  // display names afterwards), every remaining audible mic chunk under "Me",
  // so computeTalkTime's micWasDiarized branch derives the "Me" row from
  // spans instead of the raw chunk count.
  micSegments: DiarSegment[];
  relabeled: number;
  dropped: number;
  // P2-4 (SPEC_SAFETY_NET_2026-10-31 §4.4): every mic chunk this step
  // voice-matched ("mic-NNN"), whether later kept or dropped as sys-covered
  // echo. When ALL matches are dropped, micSegments comes back empty — the
  // caller must still treat the mic channel as segmented (the sys speaker
  // timeline accounts for that speech) or computeTalkTime's chunk-count
  // fallback double-counts "Me".
  attributedKeys: Set<string>;
}

// Diarization-time counterpart of runMicDiarizationStep for the case it
// deliberately skips (sys diarization found speakers): attribute mic-channel
// echo into those speakers' label space. Mutates `speakersRecord` in place
// (segments/entryAssignments/micEchoAttribution diagnostics) so `meet rename`,
// `meet speakers suggest` and the parakeet A/B transcript see the attribution
// uniformly. Fails open: any error leaves entries unmodified.
export async function runMicEchoAttributionStep(
  session: Session,
  config: Config,
  entries: TranscriptEntry[],
  speakerEmbeddings: Map<string, number[]>,
  labelOverrides: Map<string, string>,
  // Mic chunk indices whose RMS envelope correlated with the sys timeline on
  // the capture clock (final pass, P2) — acoustic evidence of speaker bleed.
  // When the final pass didn't run, null embeds every mic chunk with text
  // instead. With headphones the set is empty and the step costs nothing.
  echoCandidateIndices: Set<number> | null,
  storedRmsMap: Map<string, number>,
  speakersRecord: Record<string, unknown>,
  warn: (msg: string) => void,
  log: (msg: string) => void,
  // Keys ("mic-NNN" / "sys-NNN") the final pass already dropped as cross-
  // channel echo. Those chunks never reach `entries` (candidates below), so
  // they can't be attributed/relabeled here — but buildMicSegments still needs
  // the mic ones excluded, or a loud dropped chunk gets a "Me" span from its
  // RMS record alone. Add chunks here when this pass drops all of their entries.
  droppedEchoKeys: Set<string> = new Set(),
  captureTiming?: CaptureTiming,
): Promise<MicEchoAttributionOutcome> {
  const none: MicEchoAttributionOutcome = { entries, micSegments: [], relabeled: 0, dropped: 0, attributedKeys: new Set() };

  if (!config.micEchoAttribution) return none;
  if (speakerEmbeddings.size === 0) return none;

  const sysTextByIndex = new Map<number, string>();
  const sysSegmentsByIndex = new Map<number, WhisperSegment[]>();
  const micEntriesByIndex = new Map<number, TranscriptEntry[]>();
  for (const entry of entries) {
    if (!entry.text) continue;
    if (entry.source === "sys") {
      const previous = sysTextByIndex.get(entry.chunkIndex);
      sysTextByIndex.set(entry.chunkIndex, previous ? `${previous} ${entry.text}` : entry.text);
      if (entry.chunkSpan) {
        const segments = sysSegmentsByIndex.get(entry.chunkIndex) ?? [];
        segments.push({ ...entry.chunkSpan, text: entry.text });
        sysSegmentsByIndex.set(entry.chunkIndex, segments);
      }
    } else if (entry.source === "mic") {
      const micEntries = micEntriesByIndex.get(entry.chunkIndex) ?? [];
      micEntries.push(entry);
      micEntriesByIndex.set(entry.chunkIndex, micEntries);
    }
  }

  const registry = config.speakerRegistryEnabled ? loadRegistry(config.speakerRegistryPath) : EMPTY_REGISTRY;
  const attributed = new Map<TranscriptEntry, string>();
  const decisions: Array<Record<string, unknown>> = [];
  let embedFailed = 0;

  for (const entry of entries) {
    if (entry.source !== "mic" || !entry.text) continue;
    const { chunkIndex, chunkSpan } = entry;
    if (echoCandidateIndices && !echoCandidateIndices.has(chunkIndex)) continue;
    const wavPath = join(session.sessionDir, `mic-${String(chunkIndex).padStart(3, "0")}.wav`);
    if (!existsSync(wavPath)) continue;
    let embedding: number[];
    try {
      embedding = await embedMicEntry(config, wavPath, chunkSpan);
    } catch {
      embedFailed += 1;
      continue;
    }
    const decision = attributeMicChunk(
      embedding,
      speakerEmbeddings,
      registry,
      config.speakerMatchThreshold,
      config.micEchoMatchThreshold,
    );
    decisions.push({
      chunkIndex,
      ...(chunkSpan ? { chunkSpan } : {}),
      kind: decision.kind,
      label: decision.label ?? null,
      score: decision.score,
      runnerUp: decision.runnerUp,
    });
    if (decision.kind === "remote" && decision.label) {
      attributed.set(entry, decision.label);
    }
  }

  // Calibration data lands in speakers.json even when nothing matched.
  speakersRecord.micEchoAttribution = {
    threshold: config.micEchoMatchThreshold,
    decisions,
  };

  if (embedFailed > 0) {
    warn(`Mic echo attribution: ${embedFailed} embed call(s) failed, those chunks kept as "Me"`);
  }
  if (attributed.size === 0) return none;

  const timing = captureTiming ?? await readCaptureTiming(session.sessionDir);
  const hasTimedEcho = timedEchoMatcher(sysSegmentsByIndex, "sys",
    (source, index, segment) => projectSpeechToCaptureTime(session, timing, source, index, segment),
    config.micEchoCoverageThreshold);
  const drops = new Set<TranscriptEntry>();
  for (const entry of attributed.keys()) {
    const covered = entry.chunkSpan
      ? hasTimedEcho(entry.chunkIndex, { ...entry.chunkSpan, text: entry.text })
      : hasSysCounterpart(entry.text, entry.chunkIndex, sysTextByIndex, config.micEchoCoverageThreshold);
    if (covered) drops.add(entry);
  }

  for (const [index, micEntries] of micEntriesByIndex) {
    if (micEntries.every((entry) => drops.has(entry))) {
      droppedEchoKeys.add(`mic-${String(index).padStart(3, "0")}`);
    }
  }

  const outEntries = entries.filter((entry) => !drops.has(entry)).map((entry) => {
    const label = attributed.get(entry);
    return label ? { ...entry, speaker: labelOverrides.get(label) ?? label } : entry;
  });
  const relabeled = attributed.size - drops.size;

  let micSegments: DiarSegment[] = [];
  try {
    const { offsets } = await concatMicChunks(session.sessionDir);
    try {
      micSegments = buildMicSegments(offsets, attributed, drops, storedRmsMap, micEntriesByIndex, config.micRmsThresholdDb, droppedEchoKeys);
    } finally {
      await cleanupMicConcat(session.sessionDir);
    }
  } catch (err) {
    warn(`Mic echo attribution: talk-time segment build failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Same bookkeeping shape runMicDiarizationStep writes for the mic-only path.
  const existingAssignments = (speakersRecord.entryAssignments as
    | Array<{ source?: "mic" | "sys"; chunkIndex: number; speaker: string | null }>
    | undefined) ?? [];
  speakersRecord.entryAssignments = [
    ...existingAssignments.filter((a) => a.source !== "mic"),
    ...outEntries
      .filter((e) => e.source === "mic")
      .map((e) => ({ source: e.source, chunkIndex: e.chunkIndex, speaker: e.speaker ?? null })),
  ];
  const recordedSegments = speakersRecord.segments as DiarSegment[] | undefined;
  if (Array.isArray(recordedSegments) && micSegments.length > 0) {
    speakersRecord.segments = [...recordedSegments, ...micSegments];
  }
  speakersRecord.micEchoAttribution = {
    threshold: config.micEchoMatchThreshold,
    attributed: attributed.size,
    relabeled,
    dropped: drops.size,
    decisions,
  };

  log(`Mic echo attribution: ${attributed.size} mic utterance(s) voice-matched a remote speaker (${relabeled} relabeled, ${drops.size} dropped as echo-covered)`);

  const attributedKeys = new Set(
    [...attributed.keys()].map(({ chunkIndex }) => `mic-${String(chunkIndex).padStart(3, "0")}`),
  );

  return { entries: outEntries, micSegments, relabeled, dropped: drops.size, attributedKeys };
}

function buildMicSegments(
  offsets: Map<number, ChunkOffset>,
  attributed: Map<TranscriptEntry, string>,
  drops: Set<TranscriptEntry>,
  storedRmsMap: Map<string, number>,
  micEntriesByIndex: Map<number, TranscriptEntry[]>,
  micRmsThresholdDb: number,
  droppedEchoKeys: Set<string>,
): DiarSegment[] {
  const segments: DiarSegment[] = [];
  for (const [index, range] of offsets) {
    const key = `mic-${String(index).padStart(3, "0")}`;
    if (droppedEchoKeys.has(key)) continue;

    const entries = micEntriesByIndex.get(index) ?? [];
    if (entries.length > 0) {
      for (const entry of entries) {
        if (drops.has(entry)) continue;
        const start = entry.chunkSpan ? range.start + entry.chunkSpan.fromMs / 1000 : range.start;
        const end = entry.chunkSpan ? Math.min(range.end, range.start + entry.chunkSpan.toMs / 1000) : range.end;
        const label = attributed.get(entry);
        const rmsDb = storedRmsMap.get(key);
        if (!entry.chunkSpan && !label && rmsDb !== undefined && rmsDb < micRmsThresholdDb) continue;
        if (start < end) segments.push({ start, end, speaker: label ?? "Me" });
      }
    } else if ((storedRmsMap.get(key) ?? -Infinity) >= micRmsThresholdDb) {
      segments.push({ ...range, speaker: "Me" });
    }
  }
  return segments;
}
