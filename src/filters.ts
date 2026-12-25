import type { WhisperSegment } from "./whisper-segments.js";
import type { TranscriptEntry } from "./types.js";

export interface FinalChunkResult {
  source: "mic" | "sys";
  index: number;
  wav: string;
  text: string;
  rmsDb: number;
  peakDb: number;
  audible?: boolean;
  segments?: Array<WhisperSegment & { recoveredEntry?: TranscriptEntry }>;
  recoveredEntries?: TranscriptEntry[];
  // P2: echoFraction at the best-correlated lag against the sys timeline on
  // the capture clock, set only when the correlation already cleared
  // micEchoCorrelationThreshold (final-pass.ts). Undefined means "not
  // computed / not correlated enough".
  micEchoScore?: number;
}

const ACKNOWLEDGEMENTS = new Set([
  "да", "ага", "угу", "ок", "окей", "понятно", "хорошо", "супер",
  "ясно", "спасибо", "мм", "м", "ну", "так", "внешем",
]);

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.,!?;:…—–\-"']/g, "")
    .replace(/ё/g, "е")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(text: string): string[] {
  return normalizeForComparison(text).split(/\s+/).filter(Boolean);
}

function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection++;
  }
  const union = new Set([...a, ...b]).size;
  return intersection / union;
}

function isDuplicate(micText: string, sysText: string): boolean {
  const normMic = normalizeForComparison(micText);
  const normSys = normalizeForComparison(sysText);

  if (normMic === normSys) return true;

  if (normMic.length > 10 && normSys.length > 10) {
    if (normSys.includes(normMic) || normMic.includes(normSys)) return true;
  }

  const tokensMic = tokenize(micText);
  const tokensSys = tokenize(sysText);
  const sim = jaccardSimilarity(tokensMic, tokensSys);
  if (sim >= 0.75 && tokensMic.length >= 3) return true;

  return false;
}

// Asymmetric coverage: "is everything the mic heard already present in what
// the speakers played?" Unlike symmetric Jaccard, a sys side that legitimately
// contains more material (near-end-only speech, a ±1-chunk neighbourhood)
// doesn't drag the score down — the sys side is allowed to be a superset.
function coverageRatio(micTokens: string[], sysTokens: Set<string>): number {
  const micSet = new Set(micTokens);
  if (micSet.size === 0) return 0;
  let hit = 0;
  for (const t of micSet) {
    if (sysTokens.has(t)) hit++;
  }
  return hit / micSet.size;
}

function isAcknowledgement(text: string): boolean {
  const tokens = tokenize(text);
  if (tokens.length === 0) return false;
  if (tokens.length > 3) return false;
  return tokens.every((t) => ACKNOWLEDGEMENTS.has(t));
}

const NEGATIONS = new Set(["не", "нет", "ни", "нельзя"]);
const DEFAULT_COVERAGE_THRESHOLD = 0.75;
const DEFAULT_ECHO_FRACTION_THRESHOLD = 0.9;
// A short reply is as likely the user answering as bleed, and a few words fit
// inside any long system segment: below this many tokens a copy is dropped
// only when a single nearby segment says exactly the same.
const MIN_FUZZY_ECHO_TOKENS = 8;
// One- or two-word segments are never dropped on their own.
const MIN_KEPT_SEGMENT_TOKENS = 3;
// Whatever a copy says past its twin in the other channel was never heard there.
const MAX_ECHO_TAIL_TOKENS = 3;
// Whisper timestamps are approximate, and bleed reaches the mic a little
// after the system channel.
const ECHO_TIME_TOLERANCE_MS = 500;

// Longest-common-subsequence share of a segment's tokens inside the speech of
// the other channel that it overlaps in time. The two channels decode one
// utterance differently, so exact equality left bleed in as duplicates.
// Undefined when the segment is not just that utterance: it carries a
// different number of negations (a substring can omit or add a "не") or runs
// more than a few words past the other channel's text.
function timedEchoCoverage(tokens: string[], counterpartTokens: string[]): number | undefined {
  const lcs: number[][] = Array.from({ length: tokens.length + 1 }, () =>
    new Array<number>(counterpartTokens.length + 1).fill(0));
  for (let i = tokens.length - 1; i >= 0; i--) {
    for (let j = counterpartTokens.length - 1; j >= 0; j--) {
      lcs[i][j] = tokens[i] === counterpartTokens[j]
        ? lcs[i + 1][j + 1] + 1
        : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  let first = -1;
  let last = -1;
  let tail = tokens.length;
  for (let i = 0, j = 0; i < tokens.length && j < counterpartTokens.length;) {
    if (tokens[i] === counterpartTokens[j]) {
      if (first < 0) first = j;
      last = j;
      tail = tokens.length - 1 - i;
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  if (tail > MAX_ECHO_TAIL_TOKENS) return;
  // A leading negation sits outside the matched span but negates it.
  while (first > 0 && NEGATIONS.has(counterpartTokens[first - 1])) first--;

  const negations = (words: string[], from: number, to: number) =>
    words.slice(from, to).filter((token) => NEGATIONS.has(token)).length;
  if (negations(tokens, 0, tokens.length) !== negations(counterpartTokens, first, last + 1)) return;

  return lcs[0][0] / tokens.length;
}

export interface TimedCounterpartOptions {
  // How a copy under MIN_FUZZY_ECHO_TOKENS is judged. "exact" (default): it
  // must equal one nearby segment — a short reply is as likely the user
  // answering as bleed. "contained": it only has to sit inside one nearby
  // segment, for copies the mic split already gave to another speaker —
  // nothing of theirs is a reply from the user.
  shortCopies?: "exact" | "contained";
}

export function hasTimedCounterpart(
  segment: WhisperSegment,
  counterparts: WhisperSegment[],
  coverageThreshold = DEFAULT_COVERAGE_THRESHOLD,
  options?: TimedCounterpartOptions,
): boolean {
  const tokens = tokenize(segment.text);
  if (tokens.length === 0) return false;

  const nearby = counterparts.filter((other) => (
    other.fromMs < segment.toMs + ECHO_TIME_TOLERANCE_MS && other.toMs > segment.fromMs - ECHO_TIME_TOLERANCE_MS
  ));
  if (nearby.length === 0) return false;

  const otherTokens = nearby.flatMap(({ text }) => tokenize(text));
  if (tokens.length < MIN_FUZZY_ECHO_TOKENS) {
    if (options?.shortCopies === "contained") {
      return nearby.some((other) => timedEchoCoverage(tokens, tokenize(other.text)) === 1);
    }
    const text = tokens.join(" ");
    return nearby.some((other) => tokenize(other.text).join(" ") === text);
  }
  const coverage = timedEchoCoverage(tokens, otherTokens);
  return coverage !== undefined && coverage >= coverageThreshold;
}

export interface FilterConfig {
  silenceGate?: boolean;
  micRmsThresholdDb: number;
  // Share of a segment's tokens the other channel's speech at the same time
  // must repeat, in order, for the copy to be dropped as echo. Timed segments
  // compare against the segments they overlap; whole-chunk text falls back to
  // the sys {N-1,N,N+1} neighbourhood below.
  micEchoCoverageThreshold?: number;
  // P2: mic.micEchoScore (echoFraction at the best-correlated lag) at or
  // above this fraction is dropped as echo. Only set when final-pass.ts's
  // correlation gate (micEchoCorrelationThreshold) already passed.
  micEchoFractionThreshold?: number;
}

export type SpeechProjection = (
  source: "mic" | "sys", index: number, segment: WhisperSegment,
) => WhisperSegment | undefined;

// Both channels carry the same speech as echo. Of two overlapping copies the
// fuller one stays: the other channel's segments repeat ≥ coverageThreshold of
// its tokens, in order, and it runs at most MAX_ECHO_TAIL_TOKENS words past
// them. `counterparts` holds the other channel's segments by chunk index.
export function timedEchoMatcher(
  counterparts: Map<number, WhisperSegment[]>,
  counterpartSource: "mic" | "sys",
  project?: SpeechProjection,
  coverageThreshold = DEFAULT_COVERAGE_THRESHOLD,
  options?: TimedCounterpartOptions,
): (index: number, segment: WhisperSegment) => boolean {
  const ownSource = counterpartSource === "sys" ? "mic" : "sys";
  if (!project) {
    return (index, segment) => hasTimedCounterpart(segment, counterparts.get(index) ?? [], coverageThreshold, options);
  }

  const timeline = [...counterparts].flatMap(([index, segments]) =>
    segments.flatMap((segment) => project(counterpartSource, index, segment) ?? []));
  return (index, segment) => {
    const own = project(ownSource, index, segment);
    return own !== undefined && hasTimedCounterpart(own, timeline, coverageThreshold, options);
  };
}

export function filterEntries(
  results: FinalChunkResult[],
  config: FilterConfig,
  droppedEcho?: FinalChunkResult[],
  project?: SpeechProjection,
): FinalChunkResult[] {
  const byIndex = new Map<number, FinalChunkResult[]>();
  for (const r of results) {
    const list = byIndex.get(r.index) || [];
    list.push(r);
    byIndex.set(r.index, list);
  }

  const sysTokensByIndex = new Map<number, string[]>();
  const sysSegmentsByIndex = new Map<number, WhisperSegment[]>();
  for (const [idx, chunks] of byIndex) {
    const sys = chunks.find((c) => c.source === "sys");
    if (sys && sys.text) sysTokensByIndex.set(idx, tokenize(sys.text));
    if (sys?.segments) sysSegmentsByIndex.set(idx, sys.segments);
  }

  const coverageThreshold = config.micEchoCoverageThreshold ?? DEFAULT_COVERAGE_THRESHOLD;
  const echoFractionThreshold = config.micEchoFractionThreshold ?? DEFAULT_ECHO_FRACTION_THRESHOLD;
  const hasTimedEcho = timedEchoMatcher(sysSegmentsByIndex, "sys", project, coverageThreshold);

  // P3 (SPEC_SAFETY_NET_2026-10-31 §7 row 1): same-index mic+sys must land
  // mic-first — the live path and entriesFromSession put "Me" before the
  // sys chunk at equal timestamps, and the old sys-first push here made
  // the final rewrite flip that order.
  const keptMic = new Map<number, FinalChunkResult | null>();
  const keptMicSegments = new Map<number, WhisperSegment[]>();

  const indices = [...byIndex.keys()].sort((a, b) => a - b);
  for (const idx of indices) {
    const chunks = byIndex.get(idx) || [];
    const mic = chunks.find((c) => c.source === "mic");
    const sys = chunks.find((c) => c.source === "sys");

    let keptMicResult: FinalChunkResult | null = null;

    if (mic && mic.text) {
      // Same accumulator as the echo/duplicate drops below: the finalize safety
      // net (finalize.ts) compares the final-pass entry count against base
      // entries excluding recorded drops, so an unrecorded drop here makes it
      // see a shrunk final pass and restore this silent chunk.
      const audible = mic.audible ?? (config.silenceGate === false || mic.rmsDb >= config.micRmsThresholdDb);
      if (!audible) {
        droppedEcho?.push(mic);
      } else if (mic.segments) {
        const segments = mic.segments.filter((segment) => (
          tokenize(segment.text).length < MIN_KEPT_SEGMENT_TOKENS || !hasTimedEcho(idx, segment)
        ));
        if (segments.length > 0) {
          keptMicResult = { ...mic, text: segments.map((segment) => segment.text).join(" "), segments };
          keptMicSegments.set(idx, segments);
        } else {
          droppedEcho?.push(mic);
        }
      } else {
        // P2-3 (SPEC_SAFETY_NET_2026-10-31 §4.3): the audio-only echo score is
        // envelope correlation against sys AUDIO — whisper transcribing that sys
        // audio as nothing (music, HVAC) means there is no echo'd SPEECH to
        // duplicate, so dropping the mic entry deleted the user's only copy.
        // The drop additionally requires a sys text counterpart at the same
        // index or N±1 (mirrors mic-echo.ts's hasSysCounterpart neighbourhood).
        const hasSysTextNeighbour = (n: number): boolean =>
          [n - 1, n, n + 1].some((i) => (sysTokensByIndex.get(i)?.length ?? 0) > 0);
        const sameSys = sys && sys.text ? sys : null;

        if (mic.micEchoScore !== undefined && mic.micEchoScore >= echoFractionThreshold && hasSysTextNeighbour(idx)) {
          droppedEcho?.push(mic);
        } else if (sameSys && isDuplicate(mic.text, sameSys.text)) {
          droppedEcho?.push(mic);
        } else {
          const neighbourhood = new Set<string>();
          for (const n of [idx - 1, idx, idx + 1]) {
            const tokens = sysTokensByIndex.get(n);
            if (tokens) for (const t of tokens) neighbourhood.add(t);
          }
          if (neighbourhood.size > 0 && coverageRatio(tokenize(mic.text), neighbourhood) >= coverageThreshold) {
            droppedEcho?.push(mic);
          } else if (sameSys && isAcknowledgement(mic.text)) {
            // Duplicates and acknowledgements are the same class as echo drops —
            // a mic "ага" over sys speech is bleed — so they go into the same
            // accumulator. The finalize safety net compares final-pass entry
            // count against base entries excluding recorded drops; bare drops
            // here made it see a shrunk final pass and revert the whole thing.
            droppedEcho?.push(mic);
          } else {
            keptMicResult = mic;
          }
        }
      }
    }
    keptMic.set(idx, keptMicResult);
  }

  // A mic copy survives when it runs past its system twin, which then holds
  // nothing the mic copy lacks.
  const hasMicCounterpart = timedEchoMatcher(keptMicSegments, "mic", project, coverageThreshold);

  const kept: FinalChunkResult[] = [];
  for (const idx of indices) {
    const mic = keptMic.get(idx) ?? null;
    if (mic) kept.push(mic);

    const sys = byIndex.get(idx)?.find((c) => c.source === "sys");
    if (!sys?.text) continue;
    if (!sys.segments) {
      kept.push(sys);
      continue;
    }
    const segments = sys.segments.filter((segment) => (
      tokenize(segment.text).length < MIN_KEPT_SEGMENT_TOKENS || !hasMicCounterpart(idx, segment)
    ));
    if (segments.length === 0) {
      droppedEcho?.push(sys);
    } else {
      kept.push(segments.length === sys.segments.length
        ? sys
        : { ...sys, text: segments.map((segment) => segment.text).join(" "), segments });
    }
  }

  return kept;
}

export { normalizeForComparison, tokenize, jaccardSimilarity, isDuplicate, isAcknowledgement, coverageRatio };
