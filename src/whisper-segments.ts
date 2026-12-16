import type { TimedWord } from "./types.js";

export interface WhisperSegment {
  fromMs: number;
  toMs: number;
  text: string;
  words?: TimedWord[];
}

interface WhisperToken {
  text?: string;
  offsets?: { from?: number; to?: number };
}

export interface WhisperJsonOutput {
  transcription?: Array<{
    timestamps?: { from?: string; to?: string };
    offsets?: { from?: number; to?: number };
    text?: string;
    tokens?: WhisperToken[];
  }>;
}

export function parseWhisperJson(data: WhisperJsonOutput): WhisperSegment[] {
  const segments: WhisperSegment[] = [];
  const transcription = data.transcription || [];

  for (const seg of transcription) {
    const text = (seg.text || "").trim();
    if (!text) continue;

    let fromMs = 0;
    if (seg.offsets?.from !== undefined) {
      fromMs = seg.offsets.from;
    } else if (seg.timestamps?.from) {
      fromMs = parseTimestampMs(seg.timestamps.from);
    }

    let toMs = fromMs;
    if (seg.offsets?.to !== undefined) {
      toMs = seg.offsets.to;
    } else if (seg.timestamps?.to) {
      toMs = parseTimestampMs(seg.timestamps.to);
    }

    const words = parseTimedWords(seg.tokens, text, fromMs, toMs);
    segments.push({ fromMs, toMs, text, ...(words && { words }) });
  }

  return segments;
}

function parseTimedWords(
  tokens: WhisperToken[] | undefined,
  text: string,
  fromMs: number,
  toMs: number,
): TimedWord[] | undefined {
  if (!Array.isArray(tokens)) return;
  const words: TimedWord[] = [];
  let word: TimedWord | undefined;
  for (const token of tokens) {
    const raw = token?.text;
    if (typeof raw !== "string") return;
    if (/^\[_[A-Z0-9_]+\]$/.test(raw)) continue;
    const fragment = raw.trim();
    if (!fragment) continue;
    if (/\s/.test(fragment)) return;
    if (!word || /^\s/.test(raw)) {
      word = { text: "", fromMs: Infinity, toMs: -Infinity };
      words.push(word);
    }
    word.text += fragment;
    // Punctuation tokens can extend well into the trailing silence.
    if (/^[\p{P}\p{S}]+$/u.test(fragment)) continue;
    const start = token.offsets?.from;
    const end = token.offsets?.to;
    if (typeof start !== "number" || typeof end !== "number" ||
        !Number.isFinite(start) || !Number.isFinite(end) ||
        start < fromMs || end > toMs || start > end) return;
    word.fromMs = Math.min(word.fromMs, start);
    word.toMs = Math.max(word.toMs, end);
  }
  if (words.length < 2 || words.map((word) => word.text).join(" ") !== text ||
      words.some((word, i) => word.fromMs >= word.toMs || (i > 0 && word.fromMs < words[i - 1].toMs))) return;
  return words;
}

export function parseTimestampMs(ts: string): number {
  const parts = ts.split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const secParts = parts[2].split(/[.,]/);
  const s = parseInt(secParts[0], 10);
  const ms = secParts[1] ? parseInt(secParts[1], 10) : 0;
  return h * 3600000 + m * 60000 + s * 1000 + ms;
}
