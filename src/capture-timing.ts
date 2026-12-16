import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { MIC_OR_SYS_CHUNK_RE } from "./regex-utils.js";
import { formatRecordingTimestamp, nominalChunkStartMs } from "./assembler.js";
import type { Session, TranscriptEntry } from "./types.js";
import type { WhisperSegment } from "./whisper-segments.js";

interface CaptureAnchor {
  sampleOffset: number;
  unixMs: number;
}

const SAMPLES_PER_MS = 16;
export type CaptureTiming = ReadonlyMap<string, CaptureAnchor[]>;

export async function readCaptureTiming(sessionDir: string): Promise<Map<string, CaptureAnchor[]>> {
  const timing = new Map<string, CaptureAnchor[]>();
  const suffix = ".timing.json";
  const files = await readdir(sessionDir).catch(() => []);
  const filesPresent = new Set(files);
  await Promise.all(files.filter((name) => name.endsWith(suffix)).map(async (name) => {
    const wav = name.slice(0, -suffix.length);
    if (!MIC_OR_SYS_CHUNK_RE.test(wav) || !filesPresent.has(wav)) return;

    try {
      const anchors: unknown = JSON.parse(await readFile(join(sessionDir, name), "utf-8"));
      if (!Array.isArray(anchors) || anchors.length === 0 || anchors[0]?.sampleOffset !== 0) return;
      if (!anchors.every((anchor, index) => anchor &&
        Number.isSafeInteger(anchor.sampleOffset) && anchor.sampleOffset >= 0 &&
        Number.isSafeInteger(anchor.unixMs) && anchor.unixMs > 0 && anchor.unixMs <= 8.64e15 &&
        (index === 0 || anchor.sampleOffset > anchors[index - 1].sampleOffset))) return;
      timing.set(wav, anchors);
    } catch {
      // Legacy and incomplete sessions fall back to the nominal chunk clock.
    }
  }));
  return timing;
}

export function applyCaptureTiming(
  entries: TranscriptEntry[],
  session: Pick<Session, "startedAt" | "chunkDurationSeconds">,
  timing: CaptureTiming,
): TranscriptEntry[] {
  if (timing.size === 0 && !entries.some((entry) => entry.chunkSpan)) return entries;

  const timed = entries.map((entry) => {
    const wav = `${entry.source}-${String(entry.chunkIndex).padStart(3, "0")}.wav`;
    const offsetMs = entry.chunkSpan?.fromMs ?? 0;
    const sample = offsetMs * SAMPLES_PER_MS;
    let anchor: CaptureAnchor | undefined;
    for (const point of timing.get(wav) ?? []) {
      if (point.sampleOffset > sample) break;
      anchor = point;
    }
    const timeMs = anchor
      ? anchor.unixMs + offsetMs - anchor.sampleOffset / SAMPLES_PER_MS
      : nominalChunkStartMs(entry.chunkIndex, session.chunkDurationSeconds, session.startedAt) + offsetMs;
    return {
      entry: anchor || entry.chunkSpan ? { ...entry, timestamp: formatRecordingTimestamp(timeMs) } : entry,
      timeMs,
    };
  });
  return timed.sort((a, b) => a.timeMs - b.timeMs || Number(b.entry.source === "mic") - Number(a.entry.source === "mic"))
    .map(({ entry }) => entry);
}

export function projectSpeechToCaptureTime(
  session: Pick<Session, "startedAt" | "chunkDurationSeconds">,
  timing: CaptureTiming,
  source: "mic" | "sys",
  chunkIndex: number,
  speech: WhisperSegment,
): WhisperSegment | undefined {
  const [first, second] = captureTimeSlices(session, timing, source, chunkIndex, speech.fromMs, speech.toMs);
  // Echo matching requires a continuous interval. Diarization can compare each slice separately.
  if (!first || second) return;
  return { ...speech, fromMs: first.startMs, toMs: first.startMs + speech.toMs - speech.fromMs };
}

export function captureTimeSlices(
  session: Pick<Session, "startedAt" | "chunkDurationSeconds">,
  timing: CaptureTiming,
  source: "mic" | "sys",
  chunkIndex: number,
  fromMs: number,
  toMs: number,
): Array<{ fromMs: number; toMs: number; startMs: number }> {
  const wav = `${source}-${String(chunkIndex).padStart(3, "0")}.wav`;
  const anchors = timing.get(wav);
  if (fromMs >= toMs || (!anchors && timing.size > 0)) return [];
  if (!anchors) {
    const nominal = nominalChunkStartMs(chunkIndex, session.chunkDurationSeconds, session.startedAt);
    return [{ fromMs, toMs, startMs: nominal + fromMs }];
  }
  const slices = [];
  for (const [index, anchor] of anchors.entries()) {
    const offset = anchor.sampleOffset / SAMPLES_PER_MS;
    const next = anchors[index + 1];
    const start = Math.max(fromMs, offset);
    const end = next ? Math.min(toMs, next.sampleOffset / SAMPLES_PER_MS) : toMs;
    if (start < end) slices.push({ fromMs: start, toMs: end, startMs: anchor.unixMs + start - offset });
  }
  return slices;
}
