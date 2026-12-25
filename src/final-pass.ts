import { readdir } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { join } from "node:path";
import { copyFile } from "node:fs/promises";
import type { Session, Config, TranscriptEntry } from "./types.js";
import { loadConfig, resolveModelPath } from "./storage.js";
import { transcribeChunk, parseChunkFilename } from "./transcriber.js";
import {
  analyzeWavFileWithSamples,
  passesSilenceGate,
  frameSizeForRate,
  frameRmsDb,
  computeMicEchoScore,
  type AudioMetrics,
} from "./audio-metrics.js";
import { filterEntries, type FinalChunkResult, type FilterConfig } from "./filters.js";
import { chunkToTimestamp, compareRecordedEntries } from "./assembler.js";
import { captureTimeSlices, projectSpeechToCaptureTime, readCaptureTiming, type CaptureTiming } from "./capture-timing.js";
import { makeDeadline, throttleHold, type PressureSensor } from "./system-monitor.js";
import { MIC_OR_SYS_CHUNK_RE, sortChunkFilenames } from "./regex-utils.js";

export async function copyLiveTranscript(outputFile: string): Promise<void> {
  const livePath = outputFile.replace(/transcript\.md$/, "transcript.live.md");
  if (existsSync(outputFile)) {
    await copyFile(outputFile, livePath, constants.COPYFILE_EXCL);
  }
}

export interface AudibleChunk {
  source: "mic" | "sys";
  index: number;
  wav: string;
  wavPath: string;
  metrics: AudioMetrics;
  // false when below the source's silence-gate threshold — callers should
  // skip transcription but still account for the chunk in their own results.
  audible: boolean;
  // P2-2: the WAV could not be read at all (EIO/EACCES/truncated). Never
  // evidence of silence — callers must route these to their FAILURE path,
  // not their silence path (SPEC_SAFETY_NET_2026-10-31 §4.2).
  unreadable?: boolean;
  // Raw PCM, read once here so callers needing more than the summary metrics
  // (e.g. the P2 echo envelope) don't re-read the file. Not retained by this
  // function itself.
  samples: Int16Array;
}

// Shared chunk-iteration shape for any full re-transcription pass (whisper
// final pass, Parakeet A/B pass): same file listing, same silence gating, so
// both passes see exactly the same chunk set and their outputs are
// comparable apples-to-apples.
export async function forEachAudibleChunk(
  session: Session,
  config: Config,
  onChunk: (chunk: AudibleChunk, done: number, total: number) => Promise<void>,
  beforeChunk?: () => Promise<void>,
): Promise<void> {
  if (!existsSync(session.sessionDir)) return;

  const files = await readdir(session.sessionDir);
  const wavFiles = sortChunkFilenames(files.filter((f) => MIC_OR_SYS_CHUNK_RE.test(f)));

  const total = wavFiles.length;
  let done = 0;

  for (const wav of wavFiles) {
    const parsed = parseChunkFilename(wav);
    if (!parsed) continue;

    await beforeChunk?.();

    const wavPath = join(session.sessionDir, wav);
    const analysis = await analyzeWavFileWithSamples(wavPath);
    done++;
    if (!analysis.ok) {
      await onChunk({
        source: parsed.source,
        index: parsed.index,
        wav,
        wavPath,
        metrics: { rmsDb: -Infinity, peakDb: -Infinity },
        audible: false,
        unreadable: true,
        samples: new Int16Array(0),
      }, done, total);
      continue;
    }
    const { metrics, samples } = analysis;
    const audible = passesSilenceGate(metrics.rmsDb, parsed.source, config, samples);

    await onChunk({ source: parsed.source, index: parsed.index, wav, wavPath, metrics, audible, samples }, done, total);
  }
}

export interface FinalPassResult {
  entries: TranscriptEntry[];
  // Keys (`${source}-${paddedIndex}`) of chunks whose every entry was dropped
  // as cross-channel echo — a mic copy the sys speech covers, or a sys copy a
  // fuller mic copy covers. The finalize safety net excludes these from its
  // "did the final pass lose entries" comparison, since effective echo
  // filtering is supposed to shrink the entry count.
  droppedEchoKeys: Set<string>;
  // Every chunk that completed its final-pass processing, including audible
  // chunks whose successful transcription cleaned to empty text. Finalization
  // must not mistake those outcomes for failed transcription merely because
  // they produce no markdown entry.
  completedKeys: Set<string>;
  emptyFallbackKeys: Set<string>;
  // WAV read or decoder failures, including chunks with usable fallback text.
  failedKeys: Set<string>;
  // Mic chunk indices whose RMS envelope correlated with the sys timeline on
  // the capture clock (P2 correlation gate passed, regardless of echoFraction)
  // — acoustic evidence of speaker bleed, transcription-independent. The
  // finalize mic-echo attribution step embeds only these; with headphones the
  // set is empty and that step costs nothing.
  echoCorrelatedMicIndices: Set<number>;
}

export async function runFinalPass(
  session: Session,
  config: Config,
  onProgress?: (done: number, total: number) => void,
  liveEntries?: TranscriptEntry[],
  beforeChunk?: () => Promise<void>,
  sensor?: PressureSensor,
  captureTiming?: CaptureTiming,
): Promise<FinalPassResult> {
  const finalModelPath = resolveModelPath(config, "final");
  const results: FinalChunkResult[] = [];
  const completedKeys = new Set<string>();
  const emptyFallbackKeys = new Set<string>();
  const failedKeys = new Set<string>();
  const echoCorrelatedMicIndices = new Set<number>();
  const liveByChunk = new Map<string, TranscriptEntry[]>();
  for (const entry of liveEntries ?? []) {
    if (!entry.text) continue;
    const key = `${entry.source}-${String(entry.chunkIndex).padStart(3, "0")}`;
    const entries = liveByChunk.get(key) ?? [];
    entries.push(entry);
    liveByChunk.set(key, entries);
  }

  const timing = captureTiming ?? await readCaptureTiming(session.sessionDir);
  const frameMs = 100;
  const frameSize = frameSizeForRate(16000, frameMs);
  const micFramesByIndex = new Map<number, Map<number, number>>();
  const sysFrames = new Map<number, number>();

  // One wall-clock budget for the whole pass, threaded into every per-chunk
  // throttleHold so a many-chunk pass can't stall N × pollMs under load. Live
  // path is un-gated; only this batch pass backs off (and hard-pauses while a
  // recording is active).
  const gate = config.gateHeavyPasses ? makeDeadline(config.gateBudgetMs) : null;

  await forEachAudibleChunk(session, config, async (chunk, done, total) => {
    await throttleHold(config, gate, "final pass", sensor ? { sensor } : {});

    const key = `${chunk.source}-${String(chunk.index).padStart(3, "0")}`;

    if (chunk.unreadable) {
      // P2-2: an unreadable WAV is a failure, not a silence verdict — the key
      // must land in failedKeys (never completedKeys) so finalize preserves
      // the session directory and the recovery artifacts.
      failedKeys.add(key);
      onProgress?.(done, total);
      return;
    }

    const frames = chunk.source === "sys" ? sysFrames : new Map<number, number>();
    for (const slice of captureTimeSlices(session, timing, chunk.source, chunk.index, 0, chunk.samples.length / 16)) {
      const firstSlot = Math.ceil(slice.startMs / frameMs);
      const firstSample = Math.round((slice.fromMs + firstSlot * frameMs - slice.startMs) * 16);
      const lastSample = Math.round(slice.toMs * 16);
      const completeFrames = Math.floor((lastSample - firstSample) / frameSize);
      if (completeFrames <= 0) continue;
      const envelope = frameRmsDb(chunk.samples.subarray(firstSample, firstSample + completeFrames * frameSize), frameSize);
      for (const [offset, db] of envelope.entries()) frames.set(firstSlot + offset, db);
    }
    if (chunk.source === "mic") micFramesByIndex.set(chunk.index, frames);

    if (!chunk.audible) {
      results.push({
        source: chunk.source,
        index: chunk.index,
        wav: chunk.wav,
        text: "",
        rmsDb: chunk.metrics.rmsDb,
        peakDb: chunk.metrics.peakDb,
      });
      completedKeys.add(key);
      onProgress?.(done, total);
      return;
    }

    const recoveredEntries = liveByChunk.get(key) ?? [];
    const fallbackText = recoveredEntries.map(({ text }) => text).join(" ");
    const fallbackSegments = recoveredEntries.flatMap((entry) => entry.chunkSpan
      ? [{ ...entry.chunkSpan, text: entry.text, recoveredEntry: entry }]
      : []);
    const fallback = fallbackSegments.length === recoveredEntries.length && fallbackSegments.length > 0
      ? { segments: fallbackSegments }
      : { recoveredEntries };

    try {
      const result = await transcribeChunk(chunk.wavPath, config, chunk.index, chunk.source, {
        modelPath: finalModelPath,
        pass: "final",
        attendees: session.attendees,
      });

      const useFallback = result.decoderEmpty && fallbackText.length > 0;
      if (useFallback) emptyFallbackKeys.add(key);
      else completedKeys.add(key);

      const durationMs = Math.min(chunk.samples.length / 16, session.chunkDurationSeconds * 1000);
      const segments = result.segments?.map(({ fromMs, toMs, text, words }) => ({
        fromMs: Math.max(0, fromMs),
        toMs: Math.min(toMs, durationMs),
        text,
        words: words?.every((word) => word.fromMs >= 0 && word.toMs <= durationMs) ? words : undefined,
      }));
      const hasTimedText = segments?.length && segments.every(({ fromMs, toMs }) => fromMs < toMs);

      results.push({
        source: chunk.source,
        index: chunk.index,
        wav: chunk.wav,
        text: useFallback ? fallbackText : result.text,
        audible: chunk.audible,
        ...(useFallback ? fallback : { segments: hasTimedText ? segments : undefined }),
        rmsDb: chunk.metrics.rmsDb,
        peakDb: chunk.metrics.peakDb,
      });
    } catch {
      failedKeys.add(key);
      results.push({
        source: chunk.source,
        index: chunk.index,
        wav: chunk.wav,
        text: fallbackText,
        ...fallback,
        audible: chunk.audible,
        rmsDb: chunk.metrics.rmsDb,
        peakDb: chunk.metrics.peakDb,
      });
    }

    onProgress?.(done, total);
  }, beforeChunk);

  for (const r of results) {
    if (r.source !== "mic") continue;
    const micFrames = micFramesByIndex.get(r.index);
    if (!micFrames?.size) continue;

    const { correlation, echoFraction } = computeMicEchoScore(
      micFrames,
      sysFrames,
      config.micRmsThresholdDb,
      config.sysRmsThresholdDb
    );
    if (echoFraction > 0 && correlation >= config.micEchoCorrelationThreshold) {
      r.micEchoScore = echoFraction;
      echoCorrelatedMicIndices.add(r.index);
    }
  }

  const filterConfig: FilterConfig = {
    silenceGate: config.silenceGate,
    micRmsThresholdDb: config.micRmsThresholdDb,
    micEchoCoverageThreshold: config.micEchoCoverageThreshold,
    micEchoFractionThreshold: config.micEchoFractionThreshold,
  };

  const droppedEcho: FinalChunkResult[] = [];
  const filtered = filterEntries(results, filterConfig, droppedEcho,
    (source, index, segment) => projectSpeechToCaptureTime(session, timing, source, index, segment));
  const droppedEchoKeys = new Set(
    droppedEcho.map((r) => `${r.source}-${String(r.index).padStart(3, "0")}`)
  );

  const entries = filtered.flatMap((result): TranscriptEntry[] => {
    if (!result.text) return [];
    if (result.recoveredEntries) return result.recoveredEntries;
    const entry = {
      source: result.source,
      chunkIndex: result.index,
      timestamp: chunkToTimestamp(result.index, session.chunkDurationSeconds, session.startedAt),
      text: result.text,
    };
    return result.segments?.map(({ fromMs, toMs, text, words, recoveredEntry }) => recoveredEntry ?? ({
      ...entry,
      timestamp: chunkToTimestamp(result.index, session.chunkDurationSeconds, session.startedAt, fromMs),
      text,
      chunkSpan: { fromMs, toMs },
      ...(words && { words }),
    })) ?? [entry];
  }).sort(compareRecordedEntries);

  return { entries, droppedEchoKeys, completedKeys, emptyFallbackKeys, failedKeys, echoCorrelatedMicIndices };
}
