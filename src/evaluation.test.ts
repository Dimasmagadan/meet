import { strict as assert } from "node:assert";
import { test } from "node:test";
import { evaluateSample, normalizeWords, summarizeScores } from "./evaluation.js";

test("evaluation normalizes punctuation and Unicode and reports edit components", () => {
  assert.deepEqual(normalizeWords("ЁЖ, E\u0301lan! 42"), ["ёж", "élan", "42"]);
  const result = evaluateSample(
    { utterances: [{ text: "А б в г д е ж з и" }] },
    { utterances: [{ text: "А x в д е ж q з и" }], wallSeconds: 2 },
    8,
  );
  assert.deepEqual(result.wer, {
    referenceLength: 9, substitutions: 1, deletions: 1, insertions: 1, rate: 1 / 3,
  });
  assert.equal(result.cer?.rate, 1 / 3);
  assert.equal(result.cpwer, null);
  assert.equal(result.runtime?.rtf, 0.25);
});

test("cpWER recovers permuted labels and charges an unmatched speaker's words", () => {
  const reference = { utterances: [{ speaker: "A", text: "до встречи" }, { speaker: "B", text: "да" }] };
  const hypothesis = { utterances: [
    { speaker: "2", text: "до встречи" },
    { speaker: "1", text: "да" },
    { speaker: "3", text: "лишний текст" },
  ] };
  const result = evaluateSample(reference, hypothesis, 5);
  assert.equal(result.cpwer?.substitutions, 0);
  assert.equal(result.cpwer?.deletions, 0);
  assert.equal(result.cpwer?.insertions, 2);
  assert.equal(result.cpwer?.rate, 2 / 3);
});

test("DER maximizes overlap globally instead of choosing the largest single pair", () => {
  const reference = { segments: [
    { speaker: "A", start: 0, end: 9 },
    { speaker: "B", start: 9, end: 13 },
  ] };
  const hypothesis = { segments: [
    { speaker: "X", start: 0, end: 5 },
    { speaker: "Y", start: 5, end: 9 },
    { speaker: "X", start: 9, end: 13 },
  ] };
  const result = evaluateSample(reference, hypothesis, 13);
  assert.equal(result.der?.referenceSeconds, 13);
  assert.equal(result.der?.confusionSeconds, 5);
  assert.equal(result.der?.rate, 5 / 13);
  assert.equal(result.der?.exclusiveMergeRate, 4 / 13);
});

test("DER accounts for overlap and false alarms without duplicating overlapping turns of one speaker", () => {
  const reference = { segments: [
    { speaker: "A", start: 0, end: 2 },
    { speaker: "A", start: 0.5, end: 1.7 },
    { speaker: "B", start: 1, end: 2 },
  ] };
  const hypothesis = { segments: [
    { speaker: "X", start: 0, end: 2 },
    { speaker: "X", start: 3, end: 4 },
  ] };
  const result = evaluateSample(reference, hypothesis, 4);
  assert.deepEqual(result.der, {
    referenceSeconds: 3, missedSeconds: 1, falseAlarmSeconds: 1, confusionSeconds: 0,
    exclusiveOverlapSeconds: 1, mergedSeconds: 0, rate: 2 / 3,
    missedSpeechRate: 1 / 3, exclusiveMergeRate: 0,
  });
});

test("aggregate rates use summed denominators and include false alarms from silent clips", () => {
  const matching = evaluateSample(
    { utterances: [{ text: "один два три" }], segments: [{ speaker: "A", start: 0, end: 3 }] },
    { utterances: [{ text: "один два три" }], segments: [{ speaker: "B", start: 0, end: 3 }], wallSeconds: 4 },
    4,
  );
  const missed = evaluateSample({ utterances: [{ text: "слово" }] }, { utterances: [] }, 2);
  const silent = evaluateSample({ segments: [] }, { segments: [{ speaker: "B", start: 0, end: 1 }], wallSeconds: 2 }, 2);
  assert.equal(silent.der?.rate, null);
  const summary = summarizeScores([matching, missed, silent]);
  assert.equal(summary.wer?.samples, 2);
  assert.equal(summary.wer?.rate, 0.25);
  assert.equal(summary.der?.samples, 2);
  assert.equal(summary.der?.rate, 1 / 3);
  assert.deepEqual(summary.runtime, { samples: 2, wallSeconds: 6, audioSeconds: 6, rtf: 1 });
});
