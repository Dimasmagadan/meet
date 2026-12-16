import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rename, unlink, open } from "node:fs/promises";
import { join } from "node:path";
import type { Config, Session, TranscriptEntry } from "./types.js";
import { captureTimeSlices, type CaptureTiming } from "./capture-timing.js";
import { resolveAnalysisBin } from "./storage.js";
import { makeWavHeader } from "./audio-metrics.js";
import { applyQoS } from "./process-priority.js";
import { chunkFileRegex, sortChunkFilenames } from "./regex-utils.js";
import { AMBIGUITY_MARGIN, cosineSimilarity, isValidEmbedding } from "./speaker-registry.js";

const SAMPLE_RATE = 16000;
const WAV_HEADER_SIZE = 44;

export interface DiarSegment {
  start: number;
  end: number;
  speaker: string;
}

export interface DiarizeResult {
  segments: DiarSegment[];
  // Raw speaker id ("1", "2", ...) -> 256-d L2-normalized WeSpeaker embedding.
  // Emitted by DiarizeCommand.swift for segment-backed speakers only; absent
  // (empty) on older Swift builds, so always optional here.
  embeddings: Record<string, number[]>;
}

export interface ChunkOffset {
  start: number;
  end: number;
}

function canonicalSpeakerNumber(label: string): number {
  return Number(/^Speaker (\d+)$/.exec(label)?.[1] ?? Number.MAX_SAFE_INTEGER);
}

// Concatenates <prefix>-NNN.wav chunks (in index order) into a single WAV,
// streaming each chunk's PCM data section directly to disk. Returns an offset
// map giving each chunk's [start, end] position in the concatenated audio's
// timeline — missing indices are simply skipped, so gaps never desync later
// chunks. Shared by concatSysChunks and concatMicChunks.
async function concatChunksImpl(
  sessionDir: string,
  prefix: "sys" | "mic",
  outName: string,
): Promise<{ wavPath: string; offsets: Map<number, ChunkOffset> }> {
  const files = await readdir(sessionDir);
  const chunkFiles = sortChunkFilenames(files.filter((f) => chunkFileRegex(prefix).test(f)));

  const offsets = new Map<number, ChunkOffset>();
  const outPath = join(sessionDir, outName);
  const tmpPath = `${outPath}.tmp`;

  let cursorSeconds = 0;
  let totalDataBytes = 0;

  const out = createWriteStream(tmpPath);
  // Placeholder header, rewritten with the final size once all data is copied.
  out.write(makeWavHeader(0, SAMPLE_RATE, 1, 16));

  const indexRe = chunkFileRegex(prefix, true);
  try {
    for (const file of chunkFiles) {
      const match = indexRe.exec(file);
      if (!match) continue;
      const index = parseInt(match[1], 10);
      const filePath = join(sessionDir, file);

      const dataBytes = await copyWavData(filePath, out);
      if (dataBytes <= 0) continue;

      const durationSeconds = dataBytes / 2 / SAMPLE_RATE;
      offsets.set(index, { start: cursorSeconds, end: cursorSeconds + durationSeconds });
      cursorSeconds += durationSeconds;
      totalDataBytes += dataBytes;
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      out.end((err: Error | null | undefined) => (err ? reject(err) : resolve()));
    });
  }

  // Patch the header in place with the real data size now that it's known.
  const header = makeWavHeader(totalDataBytes, SAMPLE_RATE, 1, 16);
  await patchHeader(tmpPath, header);
  await rename(tmpPath, outPath);

  return { wavPath: outPath, offsets };
}

export async function concatSysChunks(
  sessionDir: string,
): Promise<{ wavPath: string; offsets: Map<number, ChunkOffset> }> {
  return concatChunksImpl(sessionDir, "sys", "sys-concat.wav");
}

// Mic-channel counterpart, used when sys diarization found nobody (a call
// that never went through this Mac lands entirely on the mic channel) — see
// runMicDiarizationStep in finalize.ts.
export async function concatMicChunks(
  sessionDir: string,
): Promise<{ wavPath: string; offsets: Map<number, ChunkOffset> }> {
  return concatChunksImpl(sessionDir, "mic", "mic-concat.wav");
}

async function copyWavData(filePath: string, out: NodeJS.WritableStream): Promise<number> {
  const header = Buffer.alloc(WAV_HEADER_SIZE);
  const fh = await open(filePath, "r");
  try {
    const { bytesRead } = await fh.read(header, 0, WAV_HEADER_SIZE, 0);
    if (bytesRead < WAV_HEADER_SIZE) return 0;
    const dataSize = header.readUInt32LE(40);
    if (dataSize <= 0) return 0;

    // A truncated chunk (crash mid-write, a full disk, or an aborted finalize)
    // leaves a header claiming more data than the file holds. Trusting the
    // header makes the concat over-read this chunk's silence/padding and
    // shifts cursorSeconds for it and every later chunk, so the diarizer's
    // segment times no longer line up with the transcript. Copy only the
    // bytes that are actually there.
    const { size } = await fh.stat();
    const copyBytes = Math.max(0, Math.min(dataSize, size - WAV_HEADER_SIZE));
    if (copyBytes === 0) return 0;

    await new Promise<void>((resolve, reject) => {
      const src = createReadStream(filePath, { start: WAV_HEADER_SIZE, end: WAV_HEADER_SIZE + copyBytes - 1 });
      src.on("error", reject);
      src.on("end", resolve);
      src.pipe(out, { end: false });
    });

    return copyBytes;
  } finally {
    await fh.close();
  }
}

async function patchHeader(filePath: string, header: Buffer): Promise<void> {
  const fh = await open(filePath, "r+");
  try {
    await fh.write(header, 0, header.length, 0);
  } finally {
    await fh.close();
  }
}

export async function runDiarizer(config: Config, wavPath: string, opts?: { offline?: boolean }): Promise<DiarizeResult> {
  const bin = resolveAnalysisBin(config);
  const flags = opts?.offline ? ["--offline"] : [];
  const { command, args } = applyQoS(bin, ["diarize", "--input", wavPath, ...flags], config);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(command, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`AudioAnalysis diarize failed: ${err.message}${stderr ? ` (${stderr.trim()})` : ""}`));
        return;
      }
      resolve(stdout);
    });
  });

  return parseDiarizeOutput(stdout);
}

// Parses the AudioAnalysis `diarize` JSON stdout. Pure — unit-tested against a
// captured payload to pin the Swift->Node contract (segments + embeddings)
// without running the Swift binary. Backward-compatible: a payload without
// `embeddings` (older Swift builds) yields an empty embeddings map.
export function parseDiarizeOutput(stdout: string): DiarizeResult {
  const parsed = JSON.parse(stdout) as { segments?: DiarSegment[]; embeddings?: Record<string, number[]> };
  return {
    segments: Array.isArray(parsed.segments) ? parsed.segments : [],
    embeddings: Object.fromEntries(Object.entries(parsed.embeddings ?? {}).filter(([, value]) => isValidEmbedding(value))),
  };
}

export async function cleanupSysConcat(sessionDir: string): Promise<void> {
  await unlink(join(sessionDir, "sys-concat.wav")).catch(() => {});
}

export async function cleanupMicConcat(sessionDir: string): Promise<void> {
  await unlink(join(sessionDir, "mic-concat.wav")).catch(() => {});
}

// Renumbers raw diarizer speaker IDs ("1", "2", ...) to "Speaker 1", "Speaker 2",
// ... by first appearance in time across all segments. Exported so the registry
// can map raw embedding keys to their relabeled canonical "Speaker N" labels.
export function buildSpeakerLabelMap(segments: DiarSegment[]): Map<string, string> {
  const sorted = [...segments].sort((a, b) => a.start - b.start || a.speaker.localeCompare(b.speaker, undefined, { numeric: true }));
  const map = new Map<string, string>();
  for (const seg of sorted) {
    if (!map.has(seg.speaker)) {
      map.set(seg.speaker, `Speaker ${map.size + 1}`);
    }
  }
  return map;
}

// Maps raw diarizer embeddings ("1" -> vector) to their renumbered canonical
// "Speaker N" labels, dropping raw ids that never made it into a segment
// (see the phantom-identity note in DiarizeCommand.swift) or carry an empty
// vector. Shared by the registry match step (S1) and the A/B pass (S2).
export function buildEmbeddingsByLabel(
  segments: DiarSegment[],
  embeddings: Record<string, number[]>,
): Map<string, number[]> {
  const rawToLabel = buildSpeakerLabelMap(segments);
  const byLabel = new Map<string, number[]>();
  for (const [rawId, emb] of Object.entries(embeddings)) {
    const label = rawToLabel.get(rawId);
    if (label && Array.isArray(emb) && emb.length > 0) byLabel.set(label, emb);
  }
  return byLabel;
}

// Replaces raw diarizer speaker IDs with their renumbered "Speaker N" labels.
// Idempotent: relabeling already-relabeled segments is a no-op.
export function relabelSegments(segments: DiarSegment[]): DiarSegment[] {
  if (segments.every((segment) => /^Speaker \d+$/.test(segment.speaker))) return segments.map((segment) => ({ ...segment }));
  const labelMap = buildSpeakerLabelMap(segments);
  return segments.map((s) => ({ ...s, speaker: labelMap.get(s.speaker)! }));
}

// Shared overlap-scoring loop for `source`-channel entries: majority
// time-overlap between the entry's chunk span (translated through `offsets`)
// and diarizer segments, resolved to a display label via `resolveLabel`.
// Entries below `minOverlapRatio` of their chunk duration keep no label.
// Entries on the other channel and entries for chunks missing from `offsets`
// (e.g. silence-gated) pass through unchanged.
function assignSpeakersCore(
  entries: TranscriptEntry[],
  segments: DiarSegment[],
  offsets: Map<number, ChunkOffset>,
  minOverlapRatio: number,
  source: "mic" | "sys",
  resolveLabel: (rawSpeaker: string) => string | undefined,
): TranscriptEntry[] {
  return entries.flatMap((entry) => {
    if (entry.source !== source) return [entry];
    const chunkRange = offsets.get(entry.chunkIndex);
    if (!chunkRange) return [entry];

    const start = entry.chunkSpan ? chunkRange.start + entry.chunkSpan.fromMs / 1000 : chunkRange.start;
    const end = entry.chunkSpan ? Math.min(chunkRange.start + entry.chunkSpan.toMs / 1000, chunkRange.end) : chunkRange.end;
    const duration = end - start;
    if (duration <= 0) return [entry];

    const intersecting = segments.filter((seg) => seg.start < end && seg.end > start);
    const scoreOverlap = (from: number, to: number): Map<string, number> => {
      const coverage = new Map<string, number>();
      for (const seg of intersecting) {
        const overlap = Math.min(to, seg.end) - Math.max(from, seg.start);
        if (overlap > 0) coverage.set(seg.speaker, (coverage.get(seg.speaker) ?? 0) + overlap);
      }
      return coverage;
    };
    const overlapBySpeaker = scoreOverlap(start, end);

    let bestSpeaker: string | null = null;
    let bestOverlap = 0;
    for (const [speaker, overlap] of overlapBySpeaker) {
      if (overlap > bestOverlap || (overlap === bestOverlap && bestSpeaker !== null && canonicalSpeakerNumber(speaker) < canonicalSpeakerNumber(bestSpeaker))) {
        bestOverlap = overlap;
        bestSpeaker = speaker;
      }
    }

    if (entry.chunkSpan && overlapBySpeaker.size > 1) {
      const { words, ...parent } = entry;
      const turns: TranscriptEntry[] = [];
      const labels = new Set<string>();
      for (const { fromMs, toMs, text } of words ?? []) {
        const wordStart = chunkRange.start + fromMs / 1000;
        const wordEnd = chunkRange.start + toMs / 1000;
        const coverage = scoreOverlap(wordStart, wordEnd);
        let speaker = "Unknown";
        if (coverage.size === 1) {
          for (const [raw, overlap] of coverage) {
            if (overlap >= (wordEnd - wordStart) * minOverlapRatio) speaker = resolveLabel(raw) ?? "Unknown";
          }
        }
        if (speaker !== "Unknown") labels.add(speaker);
        const previous = turns.at(-1);
        if (previous?.speaker === speaker && previous.chunkSpan) {
          previous.text += " " + text;
          previous.chunkSpan.toMs = toMs;
        } else {
          turns.push({ ...parent, speaker, text, chunkSpan: { fromMs, toMs } });
        }
      }
      return labels.size > 1 ? turns : [{ ...entry, speaker: "Unknown" }];
    }
    if (!bestSpeaker || bestOverlap / duration < minOverlapRatio) {
      return [entry.chunkSpan && source === "mic" ? { ...entry, speaker: "Unknown" } : entry];
    }

    const label = resolveLabel(bestSpeaker);
    return [label ? { ...entry, speaker: label } : entry];
  });
}

// Assigns a speaker label to each sys entry, deriving canonical "Speaker N"
// labels itself from raw diarizer ids via buildSpeakerLabelMap.
export function assignSpeakers(
  entries: TranscriptEntry[],
  segments: DiarSegment[],
  offsets: Map<number, ChunkOffset>,
  minOverlapRatio: number = 0.3,
): TranscriptEntry[] {
  if (segments.length === 0) return entries;
  const labelMap = buildSpeakerLabelMap(segments);
  return assignSpeakersCore(entries, segments, offsets, minOverlapRatio, "sys", (raw) => labelMap.get(raw));
}

// Mic-channel counterpart for the self/other split (runMicDiarizationStep in
// finalize.ts): `segments` already carry their final label ("Me" or
// "Speaker N", assigned by the caller from a self-voiceprint match) — used
// as-is instead of re-derived, since buildSpeakerLabelMap would treat "Me" as
// a fresh raw id and renumber everything from scratch.
export function assignLabeledSpeakers(
  entries: TranscriptEntry[],
  segments: DiarSegment[],
  offsets: Map<number, ChunkOffset>,
  minOverlapRatio: number = 0.3,
): TranscriptEntry[] {
  if (segments.length === 0) return entries;
  return assignSpeakersCore(entries, segments, offsets, minOverlapRatio, "mic", (raw) => raw);
}

// Chunk-position map without the concat: reads only each chunk's 44-byte WAV
// header and applies the same truncated-copy rule as copyWavData, so the
// offsets match what concatChunksImpl would compute. Used when one channel's
// concat timeline is needed but its WAV was already built and deleted (sys
// diarization runs first and cleans up sys-concat.wav before the mic step).
export async function computeChunkOffsets(
  sessionDir: string,
  prefix: "sys" | "mic",
): Promise<Map<number, ChunkOffset>> {
  const files = await readdir(sessionDir);
  const chunkFiles = sortChunkFilenames(files.filter((f) => chunkFileRegex(prefix).test(f)));

  const offsets = new Map<number, ChunkOffset>();
  const indexRe = chunkFileRegex(prefix, true);
  let cursorSeconds = 0;
  for (const file of chunkFiles) {
    const match = indexRe.exec(file);
    if (!match) continue;
    const durationSeconds = await wavDataSeconds(join(sessionDir, file));
    if (durationSeconds <= 0) continue;
    const index = parseInt(match[1], 10);
    offsets.set(index, { start: cursorSeconds, end: cursorSeconds + durationSeconds });
    cursorSeconds += durationSeconds;
  }
  return offsets;
}

async function wavDataSeconds(filePath: string): Promise<number> {
  const header = Buffer.alloc(WAV_HEADER_SIZE);
  const fh = await open(filePath, "r");
  try {
    const { bytesRead } = await fh.read(header, 0, WAV_HEADER_SIZE, 0);
    if (bytesRead < WAV_HEADER_SIZE) return 0;
    const dataSize = header.readUInt32LE(40);
    if (dataSize <= 0) return 0;
    const { size } = await fh.stat();
    const copyBytes = Math.max(0, Math.min(dataSize, size - WAV_HEADER_SIZE));
    return copyBytes / 2 / SAMPLE_RATE;
  } finally {
    await fh.close();
  }
}

// Fraction of a mic cluster's own speaking time that must fall inside one sys
// speaker's segments before the cluster is treated as that speaker's bleed.
// Below it the cluster gets a fresh label: a physically present guest talks
// on the mic without ever playing through the speakers.
const MIC_SYS_OVERLAP_ADOPT = 0.5;

export interface MicClusterMergeInput {
  // Mic-channel diarizer segments carrying RAW cluster ids ("1", "2", ...).
  segments: DiarSegment[];
  // Raw cluster id -> centroid embedding (from the same diarizer run).
  embeddings: Record<string, number[]>;
  // Chunk position maps of both channels, same timeline conventions as
  // concatChunksImpl. Each channel's PCM timeline is mapped to capture time.
  micOffsets: Map<number, ChunkOffset>;
  sysOffsets: Map<number, ChunkOffset>;
  session: Pick<Session, "startedAt" | "chunkDurationSeconds">;
  captureTiming: CaptureTiming;
  // Sys-channel diarization result, canonical "Speaker N" labels.
  sysSegments: DiarSegment[];
  // Canonical sys label -> clean centroid (sys diarization embeddings).
  sysCentroids: Map<string, number[]>;
  // Raw mic cluster ids whose centroid matched the enrolled self print.
  selfRawIds: Set<string>;
  // Cosine bar for adopting a sys label by voiceprint (speakerMatchThreshold).
  voiceThreshold: number;
  overlapThreshold?: number;
}

export interface MicClusterMergeResult {
  // Raw cluster id -> final label ("Me", adopted "Speaker N", or fresh
  // "Speaker N" continuing after the highest sys number).
  labelByRaw: Map<string, string>;
  // Labels adopted from the sys numbering (registry already matched those —
  // the caller must not re-register the bleed-degraded mic cluster against
  // the same global voice).
  adoptedLabels: Set<string>;
  // Fresh mic-only labels (registered cross-session like the sys-dead path).
  freshLabels: Set<string>;
}

// Merges mic-channel diarizer clusters into the label space of a sys
// diarization that already found speakers. Decision per cluster, in order:
//
//   1. self print match -> "Me" (the mic path is clean for the user's own
//      voice; a self match is ground truth).
//   2. voiceprint adoption — cosine to a sys label's clean centroid above
//      `voiceThreshold` with a clear margin over the runner-up.
//   3. time-overlap adoption — the cluster speaks almost exclusively while
//      one sys speaker's segments play on the capture clock.
//      This is the deterministic signal for bleed: the sys audio is exactly
//      what the speakers played, so a non-self voice audible on the mic only
//      during that playback is that speaker leaking in.
//   4. otherwise a fresh "Speaker N" (physically present guest, or a voice
//      neither signal can place).
//
// With `sysSegments` empty the sys-dependent branches never fire and every
// non-self cluster gets a fresh number from 1 — the pre-merge (sys-dead)
// numbering, so this one function covers both gating cases.
export function mergeMicClustersWithSys(input: MicClusterMergeInput): MicClusterMergeResult {
  const { segments, embeddings, micOffsets, sysOffsets, session, captureTiming, sysSegments, sysCentroids, selfRawIds, voiceThreshold } = input;
  const overlapThreshold = input.overlapThreshold ?? MIC_SYS_OVERLAP_ADOPT;

  const firstAppearance = new Map<string, number>();
  for (const seg of [...segments].sort((a, b) => a.start - b.start || a.speaker.localeCompare(b.speaker, undefined, { numeric: true }))) {
    if (!firstAppearance.has(seg.speaker)) firstAppearance.set(seg.speaker, firstAppearance.size);
  }

  let maxSysNumber = 0;
  for (const seg of sysSegments) {
    const n = canonicalSpeakerNumber(seg.speaker);
    if (n !== Number.MAX_SAFE_INTEGER) maxSysNumber = Math.max(maxSysNumber, n);
  }

  const segmentsByRaw = new Map<string, DiarSegment[]>();
  for (const seg of segments) {
    const list = segmentsByRaw.get(seg.speaker) ?? [];
    list.push(seg);
    segmentsByRaw.set(seg.speaker, list);
  }

  const sysTimeline = projectDiarizationToCaptureTime(sysSegments, sysOffsets, session, captureTiming, "sys");

  const labelByRaw = new Map<string, string>();
  const adoptedLabels = new Set<string>();
  const freshLabels = new Set<string>();
  let freshCounter = maxSysNumber;

  for (const [rawId] of [...firstAppearance.entries()].sort((a, b) => a[1] - b[1])) {
    if (selfRawIds.has(rawId)) {
      labelByRaw.set(rawId, "Me");
      continue;
    }

    // 2. Voiceprint adoption against the clean sys centroids.
    const centroid = embeddings[rawId];
    if (Array.isArray(centroid) && isValidEmbedding(centroid) && sysCentroids.size > 0) {
      const ranked = [...sysCentroids.entries()]
        .filter(([, c]) => isValidEmbedding(c))
        .map(([label, c]) => ({ label, score: cosineSimilarity(centroid, c) }))
        .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, undefined, { numeric: true }));
      const best = ranked[0];
      const second = ranked[1] ?? null;
      if (best && best.score >= voiceThreshold && (!second || best.score - second.score >= AMBIGUITY_MARGIN)) {
        labelByRaw.set(rawId, best.label);
        adoptedLabels.add(best.label);
        continue;
      }
    }

    // 3. Time-overlap adoption: speak-along-bleed lands almost entirely
    // inside the sys speaker's playback window.
    const clusterSegments = segmentsByRaw.get(rawId) ?? [];
    const total = clusterSegments.reduce((sum, seg) => sum + Math.max(0, seg.end - seg.start), 0);
    const overlapByLabel = new Map<string, number>();
    const micTimeline = projectDiarizationToCaptureTime(clusterSegments, micOffsets, session, captureTiming, "mic");
    for (const mic of micTimeline) {
      for (const sys of sysTimeline) {
        const overlap = Math.min(mic.end, sys.end) - Math.max(mic.start, sys.start);
        if (overlap > 0) overlapByLabel.set(sys.speaker, (overlapByLabel.get(sys.speaker) ?? 0) + overlap);
      }
    }
    if (total > 0 && overlapByLabel.size > 0) {
      const ranked = [...overlapByLabel.entries()]
        .map(([label, seconds]) => ({ label, seconds }))
        .sort((a, b) => b.seconds - a.seconds || a.label.localeCompare(b.label, undefined, { numeric: true }));
      const best = ranked[0];
      const second = ranked[1] ?? null;
      const marginSeconds = AMBIGUITY_MARGIN * total;
      if (
        best.seconds / total >= overlapThreshold
        && (!second || best.seconds - second.seconds >= marginSeconds)
      ) {
        labelByRaw.set(rawId, best.label);
        adoptedLabels.add(best.label);
        continue;
      }
    }

    // 4. Fresh label, continuing after the sys numbering.
    freshCounter += 1;
    const label = `Speaker ${freshCounter}`;
    labelByRaw.set(rawId, label);
    freshLabels.add(label);
  }

  return { labelByRaw, adoptedLabels, freshLabels };
}

function projectDiarizationToCaptureTime(
  segments: DiarSegment[],
  offsets: Map<number, ChunkOffset>,
  session: MicClusterMergeInput["session"],
  timing: CaptureTiming,
  source: "mic" | "sys",
): DiarSegment[] {
  const origin = Date.parse(session.startedAt);
  const chunks = [...offsets];
  return segments.flatMap((seg) => chunks.flatMap(([index, range]) => {
    const from = (Math.max(seg.start, range.start) - range.start) * 1000;
    const to = (Math.min(seg.end, range.end) - range.start) * 1000;
    return captureTimeSlices(session, timing, source, index, from, to).map(({ fromMs, toMs, startMs }) => ({
      speaker: seg.speaker, start: (startMs - origin) / 1000, end: (startMs - origin + toMs - fromMs) / 1000,
    }));
  }));
}
