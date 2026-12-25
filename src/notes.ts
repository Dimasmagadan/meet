import { appendFileSync, existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatRecordingTimestamp } from "./assembler.js";

// In-call notes from the menu bar's notch panel ("Заметка" button). The panel
// drops one marker per note next to session.json (NoteMarker.swift); only the
// live Recorder turns markers into notes.md, since it alone knows the current
// meeting folder — a mid-call retitle moves it.

const NOTE_MARKER_RE = /^note-request-[A-Za-z0-9_-]+\.json$/;

export interface NoteMarker {
  id: string;
  text: string;
  // Wall clock of the "Заметка" click, not of the save — typing may take
  // minutes. The finalized transcript is stamped on the capture clock
  // (capture-timing.ts), so wall clock is what lines up with it.
  createdAt: string;
}

export function notesOutputPath(outputFile: string): string {
  return join(dirname(outputFile), "notes.md");
}

// No title in the header: "Rename Meeting…" moves the folder mid-call, so a
// title written at the first note could be stale by the end of it.
export function notesHeader(startedAt: string): string {
  const date = new Date(startedAt);
  const dateStr = date.toLocaleDateString("ru-RU", { year: "numeric", month: "2-digit", day: "2-digit" });
  const timeStr = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  return `# Заметки — ${dateStr} ${timeStr}\n\n`;
}

// Every line is trimmed on both ends: the continuation indent below is added
// after, so typed leading spaces can never push a line to markdown's 4-space
// code-block threshold.
export function normalizeNoteText(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).join("\n").trim();
}

// The transcript's timestamp format minus a speaker label. Continuation lines
// are indented two spaces: enough to read as part of the note, too little for
// markdown to treat them as a code block.
export function formatNoteEntry(timestamp: string, text: string): string {
  const [first, ...rest] = normalizeNoteText(text).split("\n");
  return `**[${timestamp}]** ${first}\n` + rest.map((line) => (line ? `  ${line}\n` : "\n")).join("");
}

// Returns null (the caller deletes the file) for anything that can't become a note.
export function parseNoteMarker(raw: string): NoteMarker | null {
  try {
    const data = JSON.parse(raw) as Partial<NoteMarker>;
    if (typeof data.id !== "string" || !data.id) return null;
    if (typeof data.text !== "string" || !normalizeNoteText(data.text)) return null;
    if (typeof data.createdAt !== "string" || !Number.isFinite(Date.parse(data.createdAt))) return null;
    return { id: data.id, text: data.text, createdAt: data.createdAt };
  } catch {
    return null;
  }
}

// Appends every pending marker to notes.md and deletes it only after its line
// has landed, so a failed append (meeting folder missing mid-retitle) is
// retried on the next status tick instead of losing the note. Throws when the
// append itself fails. Returns the number of notes written.
export function flushNoteMarkers(
  sessionDir: string,
  outputFile: string,
  startedAt: string,
  warn: (key: string, err: unknown) => void = () => {},
): number {
  if (!existsSync(sessionDir)) return 0;
  const pending: Array<NoteMarker & { path: string }> = [];
  // Sorted for a deterministic order of drops/warnings; the notes themselves
  // are ordered by click time below.
  for (const name of readdirSync(sessionDir).sort()) {
    if (!NOTE_MARKER_RE.test(name)) continue;
    const path = join(sessionDir, name);
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (err) {
      warn(`note-marker:read:${name}`, err);
      continue;
    }
    const marker = parseNoteMarker(raw);
    if (!marker) {
      warn(`note-marker:${name}`, new Error("invalid note marker, dropped"));
      unlinkSync(path);
      continue;
    }
    pending.push({ ...marker, path });
  }
  if (pending.length === 0) return 0;

  // Click order, not write order: two notes saved inside one status tick land
  // in the order they were started.
  pending.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || compareStrings(a.id, b.id));

  const notesPath = notesOutputPath(outputFile);
  if (!existsSync(notesPath)) appendFileSync(notesPath, notesHeader(startedAt), "utf-8");
  for (const marker of pending) {
    appendFileSync(notesPath, formatNoteEntry(formatRecordingTimestamp(Date.parse(marker.createdAt)), marker.text), "utf-8");
    unlinkSync(marker.path);
  }
  return pending.length;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
