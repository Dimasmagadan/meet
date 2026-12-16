import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { projectSpeechToCaptureTime, type CaptureTiming } from "./capture-timing.js";
import {
  filterEntries,
  isDuplicate,
  isAcknowledgement,
  normalizeForComparison,
  jaccardSimilarity,
  coverageRatio,
  tokenize,
  type FinalChunkResult,
} from "./filters.js";

function makeResult(source: "mic" | "sys", index: number, text: string, rmsDb = -30): FinalChunkResult {
  return { source, index, wav: `${source}-${String(index).padStart(3, "0")}.wav`, text, rmsDb, peakDb: rmsDb + 20 };
}

describe("normalizeForComparison", () => {
  it("lowercases and strips punctuation", () => {
    assert.strictEqual(normalizeForComparison("Привет, мир!"), "привет мир");
  });

  it("replaces ё with е", () => {
    assert.strictEqual(normalizeForComparison("Всё понятно"), "все понятно");
  });

  it("collapses whitespace", () => {
    assert.strictEqual(normalizeForComparison("  а   б  "), "а б");
  });
});

describe("tokenize", () => {
  it("splits into words", () => {
    assert.deepStrictEqual(tokenize("Привет, мир!"), ["привет", "мир"]);
  });

  it("returns empty for whitespace", () => {
    assert.deepStrictEqual(tokenize("   "), []);
  });
});

describe("jaccardSimilarity", () => {
  it("returns 1 for identical sets", () => {
    assert.strictEqual(jaccardSimilarity(["а", "б"], ["а", "б"]), 1);
  });

  it("returns 0 for disjoint sets", () => {
    assert.strictEqual(jaccardSimilarity(["а"], ["б"]), 0);
  });

  it("returns 1 for two empty sets", () => {
    assert.strictEqual(jaccardSimilarity([], []), 1);
  });

  it("returns 0 for one empty set", () => {
    assert.strictEqual(jaccardSimilarity(["а"], []), 0);
  });
});

describe("isDuplicate", () => {
  it("detects exact match after normalization", () => {
    assert.strictEqual(isDuplicate("Привет, мир!", "привет мир"), true);
  });

  it("detects containment", () => {
    assert.strictEqual(isDuplicate("давайте обсудим план", "давайте обсудим план на следующую неделю"), true);
  });

  it("detects high token overlap", () => {
    assert.strictEqual(
      isDuplicate(
        "давайте обсудим квартальные цели и метрики и задачи",
        "давайте обсудим квартальные цели и метрики и планы"
      ),
      true
    );
  });

  it("rejects different text", () => {
    assert.strictEqual(isDuplicate("новый проект стартует", "старые задачи закрыты"), false);
  });
});

describe("coverageRatio", () => {
  it("returns 1 when all mic tokens are covered", () => {
    assert.strictEqual(coverageRatio(["а", "б"], new Set(["а", "б", "в"])), 1);
  });

  it("returns 0 for an empty neighbourhood", () => {
    assert.strictEqual(coverageRatio(["а", "б"], new Set()), 0);
  });

  it("returns 0 for empty mic tokens", () => {
    assert.strictEqual(coverageRatio([], new Set(["а"])), 0);
  });

  it("is not dragged down by neighbourhood-only tokens (asymmetric)", () => {
    // sys neighbourhood has lots of extra material mic never said — coverage
    // stays 1 as long as every mic token is present, unlike symmetric Jaccard.
    const sysNeighbourhood = new Set(["а", "б", "в", "г", "д", "е", "ж", "з"]);
    assert.strictEqual(coverageRatio(["а", "б"], sysNeighbourhood), 1);
  });
});

describe("isAcknowledgement", () => {
  it("detects single ack", () => {
    assert.strictEqual(isAcknowledgement("да"), true);
    assert.strictEqual(isAcknowledgement("ага"), true);
    assert.strictEqual(isAcknowledgement("хорошо"), true);
  });

  it("detects multi-word ack", () => {
    assert.strictEqual(isAcknowledgement("да хорошо"), true);
  });

  it("rejects longer text", () => {
    assert.strictEqual(isAcknowledgement("давайте обсудим план на сегодня"), false);
  });

  it("rejects non-ack short text", () => {
    assert.strictEqual(isAcknowledgement("проект готов"), false);
  });
});

describe("filterEntries", () => {
  const config = { micRmsThresholdDb: -60 };

  it("keeps sys-only entries", () => {
    const results = [makeResult("sys", 1, "Текст")];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].source, "sys");
  });

  it("drops quiet mic below threshold", () => {
    const results = [
      makeResult("sys", 1, "Текст"),
      makeResult("mic", 1, "Тоже текст", -80),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].source, "sys");
  });

  it("records the quiet-mic drop in droppedEcho so the finalize safety net excludes it", () => {
    // An unrecorded drop makes finalize.ts see a shrunk final pass and restore
    // the silent chunk (same class as the echo/duplicate drops).
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Текст"),
      makeResult("mic", 1, "Тоже текст", -80),
    ];
    filterEntries(results, config, droppedEcho);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].source, "mic");
    assert.strictEqual(droppedEcho[0].index, 1);
  });

  it("drops duplicate mic matching sys", () => {
    const results = [
      makeResult("sys", 1, "Давайте обсудим квартальные цели"),
      makeResult("mic", 1, "Давайте обсудим квартальные цели", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].source, "sys");
  });

  it("removes only the timed mic echo and keeps the user's reply", () => {
    const echo = { fromMs: 100, toMs: 1800, text: "Выпустим релиз в пятницу" };
    const reply = { fromMs: 1200, toMs: 2400, text: "Нет, в понедельник" };
    const shortReply = { fromMs: 3000, toMs: 3400, text: "Да" };
    const laterSameWords = { ...echo, fromMs: 4600, toMs: 6000 };
    const mic = { ...makeResult("mic", 1, echo.text), segments: [echo, reply, shortReply, laterSameWords], micEchoScore: 1 };
    const sys = { ...makeResult("sys", 1, echo.text), segments: [echo, shortReply] };
    const droppedEcho: FinalChunkResult[] = [];
    const kept = filterEntries([mic, sys], config, droppedEcho);

    assert.deepEqual(kept[0].segments, [reply, shortReply, laterSameWords]);
    assert.equal(kept[0].text, "Нет, в понедельник Да Выпустим релиз в пятницу");
    assert.equal(droppedEcho.length, 0);

    filterEntries([{ ...mic, segments: [echo] }, sys], config, droppedEcho);
    assert.equal(droppedEcho[0].index, 1);

    const negated = { ...sys, segments: [{ ...echo, text: "Не выпустим релиз в пятницу" }] };
    assert.deepEqual(filterEntries([{ ...mic, segments: [echo] }, negated], config)[0].segments, [echo]);
  });

  it("uses the capture clock across chunk boundaries and keeps speech spanning a pause", () => {
    const text = "Выпустим релиз в пятницу";
    const echo = { fromMs: 100, toMs: 900, text };
    const acrossPause = { fromMs: 1000, toMs: 2000, text };
    const reply = { fromMs: 2300, toMs: 2500, text: "Нет." };
    const mic = { ...makeResult("mic", 2, text), segments: [echo, acrossPause, reply] };
    const sys = { ...makeResult("sys", 1, text), segments: [
      { fromMs: 28100, toMs: 28900, text },
      { fromMs: 29000, toMs: 30000, text },
    ] };
    const session = { startedAt: "2026-12-16T12:00:00Z", chunkDurationSeconds: 30 };
    const start = Date.parse(session.startedAt);
    const timing: CaptureTiming = new Map([
      ["mic-002.wav", [{ sampleOffset: 0, unixMs: start + 28000 }, { sampleOffset: 24000, unixMs: start + 70000 }]],
      ["sys-001.wav", [{ sampleOffset: 0, unixMs: start }]],
    ]);
    const kept = filterEntries([sys, mic], config, [],
      (source, index, segment) => projectSpeechToCaptureTime(session, timing, source, index, segment));
    assert.deepStrictEqual(kept.find(({ source }) => source === "mic")?.segments, [acrossPause, reply]);
  });

  it("drops mic acknowledgement during sys speech", () => {
    const results = [
      makeResult("sys", 1, "Нам нужно сделать презентацию к пятнице"),
      makeResult("mic", 1, "да", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].source, "sys");
  });

  it("keeps strong distinct mic speech", () => {
    const results = [
      makeResult("sys", 1, "Нам нужно обновить сайт"),
      makeResult("mic", 1, "Я займусь финансовыми страницами завтра после обеда", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 2);
  });

  it("keeps mic-only entries above threshold", () => {
    const results = [makeResult("mic", 1, "Я расскажу про новые фичи", -30)];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 1);
    assert.strictEqual(filtered[0].source, "mic");
  });

  it("keeps a short but distinct mic reply when sys has text (no ack/echo/duplicate evidence)", () => {
    // Previously dropped unconditionally for being <=3 tokens even though it's
    // none of duplicate, echo, or acknowledgement — killed real short replies
    // like "Нет, не согласен". Short text is only dropped with actual evidence.
    const results = [
      makeResult("sys", 1, "Давайте начнем с обзора"),
      makeResult("mic", 1, "начали работу сегодня", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 2);
  });

  it("drops mic echo whose leading sentence lives in sys N-1 (row 2)", () => {
    // Signature of window misalignment: mic-2 carries a leading sentence that
    // sys already emitted in chunk 1, which tanks symmetric Jaccard against
    // sys-2 alone but is fully covered by the {N-1,N,N+1} neighbourhood.
    const results = [
      makeResult("sys", 1, "У нас он разделялась по правильным источникам"),
      makeResult("sys", 2, "У нас есть мероприятие FUN мероприятие онлайн ХАП сейчас приходит"),
      makeResult(
        "mic",
        2,
        "У нас он разделялась по правильным источникам У нас есть мероприятие онлайн ХАП сейчас приходит",
        -30
      ),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 0);
  });

  it("keeps a genuinely distinct mic topic even with neighbourhood text present (row 4)", () => {
    const results = [
      makeResult("sys", 1, "Или по какому-то другому и ты там передаешь отдельно"),
      makeResult("mic", 1, "Сейчас разделения на онлайн офлайн в коде нет вообще никакого", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 2);
  });

  it("drops mic entries flagged by micEchoScore (P2) even without text overlap", () => {
    const results = [
      makeResult("sys", 1, "Что-то сказанное в динамики"),
      { ...makeResult("mic", 1, "Совершенно другой текст без пересечения слов", -30), micEchoScore: 0.95 },
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 0);
  });

  it("keeps mic entries when micEchoScore is below the fraction threshold", () => {
    const results = [
      makeResult("sys", 1, "Что-то сказанное в динамики"),
      { ...makeResult("mic", 1, "Я лично добавил кое-что важное сюда", -30), micEchoScore: 0.2 },
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 1);
  });

  // P2-3 (SPEC_SAFETY_NET_2026-10-31 §4.3): the audio-only echo score is
  // envelope correlation against sys audio. If whisper transcribed that sys
  // audio as nothing (music, HVAC), there is no echo'd speech to duplicate —
  // dropping the mic entry deleted the user's only copy of the sentence.
  it("micEchoScore alone does not drop mic speech when the sys channel has no text", () => {
    // The review's exact probe: mic real speech + score 1.0 + sys present-but-textless.
    const results = [
      { ...makeResult("sys", 1, "", -30) },
      { ...makeResult("mic", 1, "это важная реплика пользователя", -30), micEchoScore: 1.0 },
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 1);
  });

  it("sys text at the same index allows the micEchoScore drop", () => {
    const results = [
      makeResult("sys", 1, "Что-то сказанное в динамики"),
      { ...makeResult("mic", 1, "Совершенно другой текст без пересечения слов", -30), micEchoScore: 0.95 },
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 0);
  });

  it("sys text at N±1 allows the micEchoScore drop (chunk-boundary drift)", () => {
    const results = [
      { ...makeResult("mic", 1, "Совершенно другой текст без пересечения слов", -30), micEchoScore: 0.95 },
      makeResult("sys", 2, "Текст соседнего чанка, куда сместился отклик"),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 0);
  });

  it("populates the droppedEcho accumulator for a coverage drop (row 1: Jaccard just misses, coverage catches it)", () => {
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Привет Здорово Мы хотели уточнить у тебя по разделу мероприятия"),
      makeResult("mic", 1, "Всем привет Мы хотели уточнить тебя по разделу мероприятия", -30),
    ];
    filterEntries(results, config, droppedEcho);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].source, "mic");
  });

  it("populates the droppedEcho accumulator for a micEchoScore drop", () => {
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Что-то сказанное в динамики"),
      { ...makeResult("mic", 1, "Совершенно другой текст без пересечения слов", -30), micEchoScore: 0.95 },
    ];
    filterEntries(results, config, droppedEcho);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].source, "mic");
  });

  it("populates the droppedEcho accumulator for a duplicate drop (B1)", () => {
    // Duplicates are the same class as echo drops: without this record the
    // finalize safety net sees a shrunk final pass and reverts the whole
    // turbo transcript, re-admitting the echo it just filtered.
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Давайте обсудим квартальные цели"),
      makeResult("mic", 1, "Давайте обсудим квартальные цели", -30),
    ];
    filterEntries(results, config, droppedEcho);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].source, "mic");
    assert.strictEqual(droppedEcho[0].index, 1);
  });

  it("populates the droppedEcho accumulator for an acknowledgement drop (B1)", () => {
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Нам нужно сделать презентацию к пятнице"),
      makeResult("mic", 1, "ага", -30),
    ];
    filterEntries(results, config, droppedEcho);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].source, "mic");
  });

  it("drops a mic echo covered only by the N-1 sys neighbourhood when same-index sys is empty (B6)", () => {
    // Chunk boundaries aren't utterance-aligned: the sys counterpart lands in
    // chunk 1 while sys-2 is silent. The coverage gate must still fire —
    // previously the whole block was gated on sys[N] text and this mic entry
    // kept the wrong "Me" label.
    const droppedEcho: FinalChunkResult[] = [];
    const results = [
      makeResult("sys", 1, "Привет Мы хотели уточнить у тебя по разделу мероприятия"),
      makeResult("sys", 2, ""),
      makeResult("mic", 2, "Привет Мы хотели уточнить у тебя по разделу мероприятия", -30),
    ];
    const filtered = filterEntries(results, config, droppedEcho);
    assert.strictEqual(filtered.filter((r) => r.source === "mic").length, 0);
    assert.strictEqual(droppedEcho.length, 1);
    assert.strictEqual(droppedEcho[0].index, 2);
  });

  it("keeps a distinct mic chunk when no same-index or neighbourhood sys text exists at all", () => {
    // Coverage gate now runs outside the same-index guard, so confirm it
    // doesn't over-fire on an empty neighbourhood (mic-only meeting).
    const results = [
      makeResult("mic", 1, "Я расскажу про новые фичи", -30),
      makeResult("mic", 2, "И про архитектуру тоже", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 2);
  });

  it("handles multiple indices in order — mic before sys at the same index (P3 row 1)", () => {
    const results = [
      makeResult("sys", 1, "Первый"),
      makeResult("mic", 1, "да", -30),
      makeResult("sys", 2, "Второй"),
      makeResult("mic", 2, "Я подготовлю отчет к вечеру", -30),
    ];
    const filtered = filterEntries(results, config);
    assert.strictEqual(filtered.length, 3);
    // Index 1: the mic "да" is an acknowledgement over sys text → dropped;
    // sys-1 remains. Index 2: both survive — mic first, matching the live
    // path / entriesFromSession order (the old loop pushed sys first).
    assert.strictEqual(filtered[0].source, "sys");
    assert.strictEqual(filtered[0].index, 1);
    assert.strictEqual(filtered[1].source, "mic");
    assert.strictEqual(filtered[1].index, 2);
    assert.strictEqual(filtered[2].source, "sys");
    assert.strictEqual(filtered[2].index, 2);
  });
});
