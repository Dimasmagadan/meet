import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { formatNoteEntry, flushNoteMarkers, notesHeader, notesOutputPath, parseNoteMarker } from "./notes.js";
import { formatRecordingTimestamp } from "./assembler.js";

const STARTED_AT = "2026-12-25T11:30:00.000Z";
const CLICKED_LATE = "2026-12-25T11:41:05.250Z";
const CLICKED_EARLY = "2026-12-25T11:32:10.500Z";

function makeDirs() {
  const root = mkdtempSync(join(tmpdir(), "meet-notes-"));
  const sessionDir = join(root, "session");
  const meetingDir = join(root, "2026-12-25_14-30-standup");
  mkdirSync(sessionDir);
  mkdirSync(meetingDir);
  return { root, sessionDir, meetingDir, outputFile: join(meetingDir, "transcript.md") };
}

function dropMarker(sessionDir: string, name: string, body: unknown) {
  writeFileSync(join(sessionDir, name), typeof body === "string" ? body : JSON.stringify(body), "utf-8");
}

test("formatNoteEntry: single-line note gets the transcript timestamp format", () => {
  assert.equal(formatNoteEntry("14:32:10", "Попросить доступ"), "**[14:32:10]** Попросить доступ\n");
});

test("formatNoteEntry: continuation lines are indented two spaces, blank lines kept", () => {
  assert.equal(
    formatNoteEntry("14:41:05", "Первая\nВторая\n\nТретья"),
    "**[14:41:05]** Первая\n  Вторая\n\n  Третья\n",
  );
});

test("formatNoteEntry: CRLF, leading/trailing spaces and outer blank lines are normalized", () => {
  assert.equal(formatNoteEntry("14:41:05", "\r\n\r\n  текст  \r\nещё  \r\n"), "**[14:41:05]** текст\n  ещё\n");
});

test("formatNoteEntry: typed indentation never reaches markdown's code-block threshold", () => {
  assert.equal(formatNoteEntry("14:41:05", "пункт\n      глубоко\n\tтаб"), "**[14:41:05]** пункт\n  глубоко\n  таб\n");
});

test("notesHeader: Russian date and start time, no title", () => {
  assert.match(notesHeader(STARTED_AT), /^# Заметки — \d{2}\.\d{2}\.2026 \d{2}:\d{2}\n\n$/);
});

test("notesOutputPath: notes.md sits next to the transcript", () => {
  assert.equal(notesOutputPath("/Meetings/2026-12-25_14-30-standup/transcript.md"), "/Meetings/2026-12-25_14-30-standup/notes.md");
});

test("parseNoteMarker: accepts a valid marker", () => {
  assert.deepEqual(parseNoteMarker(JSON.stringify({ id: "abc", text: " текст ", createdAt: CLICKED_EARLY })), {
    id: "abc",
    text: " текст ",
    createdAt: CLICKED_EARLY,
  });
});

test("parseNoteMarker: rejects blank text, bad date, missing fields, non-objects and invalid JSON", () => {
  const bad = [
    { id: "abc", text: "  \n ", createdAt: CLICKED_EARLY },
    { id: "abc", text: "текст", createdAt: "not a date" },
    { id: "abc", text: "текст" },
    { id: "", text: "текст", createdAt: CLICKED_EARLY },
    { text: "текст", createdAt: CLICKED_EARLY },
    { id: "abc", text: 42, createdAt: CLICKED_EARLY },
  ];
  for (const body of bad) assert.equal(parseNoteMarker(JSON.stringify(body)), null, JSON.stringify(body));
  assert.equal(parseNoteMarker("not json"), null);
  assert.equal(parseNoteMarker("[1,2]"), null);
  assert.equal(parseNoteMarker('"x"'), null);
});

test("flushNoteMarkers: nothing pending writes no file and ignores unrelated files", () => {
  const { root, sessionDir, meetingDir, outputFile } = makeDirs();
  try {
    dropMarker(sessionDir, "ask-request.json", { id: "q", question: "hi" });
    dropMarker(sessionDir, "retitle-request.json", { title: "t", newOutputDir: "/x" });
    dropMarker(sessionDir, "note-request-.tmp", {});
    dropMarker(sessionDir, "session.json", {});
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT), 0);
    assert.deepEqual(readdirSync(meetingDir), []);
    assert.deepEqual(readdirSync(sessionDir).sort(), ["ask-request.json", "note-request-.tmp", "retitle-request.json", "session.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("flushNoteMarkers: missing session dir is a no-op", () => {
  const { root, sessionDir, outputFile } = makeDirs();
  try {
    rmSync(sessionDir, { recursive: true });
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("flushNoteMarkers: header once, click-time stamps in click order, markers deleted", () => {
  const { root, sessionDir, outputFile } = makeDirs();
  try {
    // Written in the opposite of click order: the later click's marker lands first.
    dropMarker(sessionDir, "note-request-late.json", { id: "late", text: "Вторая по клику", createdAt: CLICKED_LATE });
    dropMarker(sessionDir, "note-request-early.json", { id: "early", text: "Первая\n  две строки", createdAt: CLICKED_EARLY });
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT), 2);
    assert.deepEqual(readdirSync(sessionDir), []);

    const notesPath = join(outputFile, "..", "notes.md");
    assert.equal(
      readFileSync(notesPath, "utf-8"),
      notesHeader(STARTED_AT) +
        `**[${formatRecordingTimestamp(Date.parse(CLICKED_EARLY))}]** Первая\n  две строки\n` +
        `**[${formatRecordingTimestamp(Date.parse(CLICKED_LATE))}]** Вторая по клику\n`,
    );
    assert.match(readFileSync(notesPath, "utf-8"), /\*\*\[\d{2}:\d{2}:\d{2}\]\*\* Первая/);

    // A later note appends under the same header.
    dropMarker(sessionDir, "note-request-third.json", { id: "third", text: "Третья", createdAt: "2026-12-25T11:50:00.000Z" });
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT), 1);
    const content = readFileSync(notesPath, "utf-8");
    assert.equal(content.match(/^# /gm)?.length, 1, "header must not repeat");
    assert.equal(content.trimEnd().split("\n").at(-1), `**[${formatRecordingTimestamp(Date.parse("2026-12-25T11:50:00.000Z"))}]** Третья`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("flushNoteMarkers: invalid markers are dropped with a warning, valid ones still land", () => {
  const { root, sessionDir, outputFile } = makeDirs();
  try {
    const warnings: string[] = [];
    dropMarker(sessionDir, "note-request-broken.json", "{not json");
    dropMarker(sessionDir, "note-request-blank.json", { id: "blank", text: "   ", createdAt: CLICKED_EARLY });
    dropMarker(sessionDir, "note-request-good.json", { id: "good", text: "Нормальная", createdAt: CLICKED_EARLY });
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT, (key) => warnings.push(key)), 1);
    assert.deepEqual(readdirSync(sessionDir), []);
    // Directory order, now sorted by name.
    assert.deepEqual(warnings, ["note-marker:note-request-blank.json", "note-marker:note-request-broken.json"]);
    assert.match(readFileSync(join(outputFile, "..", "notes.md"), "utf-8"), /\*\*\[\d{2}:\d{2}:\d{2}\]\*\* Нормальная\n$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("flushNoteMarkers: a missing meeting folder keeps the markers for the next tick", () => {
  const { root, sessionDir, meetingDir, outputFile } = makeDirs();
  try {
    dropMarker(sessionDir, "note-request-a.json", { id: "a", text: "текст", createdAt: CLICKED_EARLY });
    rmSync(meetingDir, { recursive: true });
    assert.throws(() => flushNoteMarkers(sessionDir, outputFile, STARTED_AT));
    assert.deepEqual(readdirSync(sessionDir), ["note-request-a.json"], "a failed append must not consume the marker");

    mkdirSync(meetingDir);
    assert.equal(flushNoteMarkers(sessionDir, outputFile, STARTED_AT), 1);
    assert.deepEqual(readdirSync(sessionDir), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
