import { appendFile } from "node:fs/promises";
import type { TranscriptEntry, Session } from "./types.js";
import type { TalkTimeStats } from "./talk-time.js";
import { formatTalkTimeSection } from "./talk-time.js";
import { writeAtomic } from "./storage.js";

export function nominalChunkStartMs(chunkIndex: number, chunkDurationSeconds: number, startedAt: string): number {
  return Date.parse(startedAt) + (chunkIndex - 1) * chunkDurationSeconds * 1000;
}

export function chunkToTimestamp(chunkIndex: number, chunkDurationSeconds: number, startedAt: string, chunkOffsetMs = 0): string {
  return formatRecordingTimestamp(nominalChunkStartMs(chunkIndex, chunkDurationSeconds, startedAt) + chunkOffsetMs);
}

export function formatRecordingTimestamp(unixMs: number): string {
  const time = new Date(unixMs);
  const h = String(time.getHours()).padStart(2, "0");
  const m = String(time.getMinutes()).padStart(2, "0");
  const s = String(time.getSeconds()).padStart(2, "0");
  return `${h}:${m}:${s}`;
}

export function compareRecordedEntries(a: TranscriptEntry, b: TranscriptEntry): number {
  return a.chunkIndex - b.chunkIndex ||
    (a.chunkSpan?.fromMs ?? 0) - (b.chunkSpan?.fromMs ?? 0) ||
    Number(b.source === "mic") - Number(a.source === "mic");
}

// Whisper cuts one utterance into segments and diarization cuts again at each
// speaker change, so a line is a speaker's continuous speech inside a chunk.
export const UTTERANCE_GAP_MS = 2000;

// Entries arrive in time order with the two channels interleaved, so whether
// two of a speaker's segments sit next to each other in the array says nothing
// about whether the speaker paused. A line stays open per channel (source +
// chunk): a segment joins the line its channel left open when the speaker is
// the same and the gap is short. Another segment of that channel in between —
// a speaker change — closes the line, so nothing jumps over a turn.
export function mergeAdjacentSegments(entries: TranscriptEntry[]): TranscriptEntry[] {
  const merged: TranscriptEntry[] = [];
  const open = new Map<string, { line: TranscriptEntry; speaker: string | undefined; toMs: number }>();
  for (const entry of entries) {
    if (!entry.chunkSpan) {
      merged.push(entry);
      continue;
    }
    const key = `${entry.source}-${entry.chunkIndex}`;
    const current = open.get(key);
    const continues = current !== undefined && current.speaker === entry.speaker &&
      entry.chunkSpan.fromMs - current.toMs <= UTTERANCE_GAP_MS;
    if (continues) {
      const head = current.line;
      head.text += ` ${entry.text}`;
      head.chunkSpan = { fromMs: head.chunkSpan!.fromMs, toMs: Math.max(head.chunkSpan!.toMs, entry.chunkSpan.toMs) };
      if (head.words && entry.words) head.words = [...head.words, ...entry.words];
      else delete head.words;
      current.toMs = entry.chunkSpan.toMs;
      continue;
    }
    const line = { ...entry, chunkSpan: { ...entry.chunkSpan } };
    merged.push(line);
    open.set(key, { line, speaker: entry.speaker, toMs: entry.chunkSpan.toMs });
  }
  return merged;
}

export function entriesFromSession(
  session: Session,
  results: Map<string, string>,
  // P3 (SPEC_SAFETY_NET_2026-10-31 §7 row 6): JSONL records whose chunk never
  // made it into processedChunks (crash between the entries.jsonl append and
  // the session.json write). A stored record proves the chunk was
  // transcribed, so it is treated as done; its text arrives via `results`
  // (buildBaseResults folds stored text in). Empty-text records are skipped
  // by the !text guard below.
  extraChunks: Array<{ source: "mic" | "sys"; index: number }> = [],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];

  const seen = new Set(
    session.processedChunks.map((c) => `${c.source}-${String(c.index).padStart(3, "0")}`),
  );
  const chunks: Array<{ source: "mic" | "sys"; index: number; status?: string; speaker?: string }> = [
    ...session.processedChunks,
    ...extraChunks.filter((c) => !seen.has(`${c.source}-${String(c.index).padStart(3, "0")}`)),
  ];

  for (const chunk of chunks) {
    // Extra (JSONL-only) chunks have no status — the record itself proves the
    // chunk completed transcription.
    if (chunk.status !== undefined && chunk.status !== "done") continue;
    const key = `${chunk.source}-${String(chunk.index).padStart(3, "0")}`;
    const text = results.get(key) || "";
    if (!text) continue;
    const timestamp = chunkToTimestamp(chunk.index, session.chunkDurationSeconds, session.startedAt);
    entries.push({ source: chunk.source, chunkIndex: chunk.index, timestamp, text, ...(chunk.speaker ? { speaker: chunk.speaker } : {}) });
  }

  entries.sort((a, b) => {
    if (a.chunkIndex !== b.chunkIndex) return a.chunkIndex - b.chunkIndex;
    return a.source === "mic" ? -1 : 1;
  });

  return entries;
}

export function formatEntry(entry: TranscriptEntry): string {
  if (entry.source === "file") {
    return `**[${entry.timestamp}]** ${entry.text}\n`;
  }
  // Mic entries default to "Me", but runMicDiarizationStep (finalize.ts) can
  // assign a real speaker label when the mic channel held more than one voice
  // (a call that never went through this Mac) — entry.speaker wins when set.
  const label = entry.speaker ?? (entry.source === "mic" ? "Me" : "Others");
  return `**[${entry.timestamp}] ${label}:** ${entry.text}\n`;
}

export function makeHeader(title: string, startedAt: string): string {
  const date = new Date(startedAt);
  const dateStr = date.toLocaleDateString("ru-RU", { year: "numeric", month: "2-digit", day: "2-digit" });
  const timeStr = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  return `# ${title} — ${dateStr} ${timeStr}\n\n`;
}

export async function appendEntry(filePath: string, entry: TranscriptEntry): Promise<void> {
  const line = formatEntry(entry);
  await appendFile(filePath, line);
}

// A notice (e.g. the empty system-audio channel warning) goes right under the
// title, ahead of the first line: the reader opening the file later must see
// why the labels look wrong before reading them.
export function assembleMarkdown(title: string, startedAt: string, entries: TranscriptEntry[], talkTime?: TalkTimeStats, notice?: string | null): string {
  const lines: string[] = [makeHeader(title, startedAt)];
  if (notice) lines.push(`> ⚠ ${notice}\n\n`);

  for (const entry of entries) {
    lines.push(formatEntry(entry));
  }

  if (talkTime) {
    lines.push("\n" + formatTalkTimeSection(talkTime));
  }

  return lines.join("");
}

export function timestampToChunkIndex(timestamp: string, chunkDurationSeconds: number, startedAt: string): number {
  const start = new Date(startedAt);
  const startSec = start.getHours() * 3600 + start.getMinutes() * 60 + start.getSeconds();
  const [h, m, s] = timestamp.split(":").map(Number);
  const entrySec = h * 3600 + m * 60 + s;
  const diff = entrySec - startSec;
  if (diff < 0) {
    const crossesMidnight = startSec >= 20 * 3600 && entrySec <= 6 * 3600;
    if (!crossesMidnight) return 1;
    const offsetSec = entrySec + 24 * 3600 - startSec;
    return Math.floor(offsetSec / chunkDurationSeconds) + 1;
  }
  return Math.floor(diff / chunkDurationSeconds) + 1;
}

export function parseTranscriptEntries(content: string, session?: { chunkDurationSeconds: number; startedAt: string }): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  // Labels: "Me"/"Others" plus anything live speaker identification wrote
  // ("Speaker N" or a registry name like "Anna") — dropping unknown labels
  // would erase those entries on crash-recovery rewrites.
  const lineRegex = /^\*\*\[(\d{2}:\d{2}:\d{2})\] (.+?):\*\*\s*(.+)$/;
  for (const line of content.split("\n")) {
    const m = lineRegex.exec(line.trim());
    if (!m) continue;
    const [, timestamp, label, text] = m;
    const source = label === "Me" ? "mic" as const : "sys" as const;
    const chunkIndex = session ? timestampToChunkIndex(timestamp, session.chunkDurationSeconds, session.startedAt) : 0;
    const speaker = label !== "Me" && label !== "Others" ? label : undefined;
    entries.push({ source, chunkIndex, timestamp, text: text.trim(), ...(speaker ? { speaker } : {}) });
  }
  return entries;
}

export function transcriptEntriesToMap(entries: TranscriptEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of entries) {
    const key = `${e.source}-${String(e.chunkIndex).padStart(3, "0")}`;
    if (!e.text) continue;
    const previous = map.get(key);
    map.set(key, previous ? `${previous} ${e.text}` : e.text);
  }
  return map;
}

export async function rewriteMarkdown(filePath: string, title: string, startedAt: string, entries: TranscriptEntry[], talkTime?: TalkTimeStats, notice?: string | null): Promise<void> {
  const markdown = assembleMarkdown(title, startedAt, entries, talkTime, notice);
  await writeAtomic(filePath, markdown);
}
