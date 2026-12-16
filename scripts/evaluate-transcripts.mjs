import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { evaluateSample, summarizeScores } from "../dist/evaluation.js";

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function transcript(data, label) {
  if ("utterances" in data) return data.utterances;
  if (Array.isArray(data.transcription)) {
    return data.transcription.map((segment) => ({ text: object(segment, label).text }));
  }
  if (typeof data.text === "string") return [{ text: data.text }];
  throw new Error(`${label} lacks utterances, Whisper transcription, or Parakeet text`);
}

async function loadOutput(value, root, label, duration) {
  const input = object(typeof value === "string" ? await readJson(resolve(root, value)) : value, label);
  let { utterances, segments, wallSeconds } = input;
  if ("transcriptFile" in input) {
    if (typeof input.transcriptFile !== "string" || "utterances" in input) throw new Error(`${label}: specify transcriptFile or utterances`);
    utterances = transcript(object(await readJson(resolve(root, input.transcriptFile)), label), label);
  } else if ("transcription" in input || "text" in input) {
    utterances = transcript(input, label);
  }
  if ("diarizationFile" in input) {
    if (typeof input.diarizationFile !== "string" || "segments" in input) throw new Error(`${label}: specify diarizationFile or segments`);
    segments = object(await readJson(resolve(root, input.diarizationFile)), label).segments;
    if (segments === undefined) throw new Error(`${label} diarizationFile lacks segments`);
  }

  if (utterances === undefined && segments === undefined) {
    throw new Error(`${label} needs utterances or diarization segments; use [] for an empty result`);
  }
  if (utterances !== undefined && (!Array.isArray(utterances) || !utterances.every((entry) =>
    entry && typeof entry.text === "string" &&
    (entry.speaker === undefined || typeof entry.speaker === "string" && entry.speaker.trim())))) {
    throw new Error(`${label}.utterances must contain text and optional nonempty speaker labels`);
  }
  if (segments !== undefined && (!Array.isArray(segments) || !segments.every((entry) =>
    entry && typeof entry.speaker === "string" && entry.speaker.trim() &&
    Number.isFinite(entry.start) && Number.isFinite(entry.end) &&
    entry.start >= 0 && entry.start < entry.end && entry.end <= duration))) {
    throw new Error(`${label}.segments must have a speaker and 0 <= start < end <= ${duration} seconds`);
  }
  if (wallSeconds !== undefined && (!Number.isFinite(wallSeconds) || wallSeconds < 0)) {
    throw new Error(`${label}.wallSeconds must be a nonnegative number`);
  }
  return { utterances, segments, wallSeconds };
}

function summarizeSystems(samples) {
  const bySystem = new Map();
  for (const sample of samples) {
    for (const [name, score] of Object.entries(sample.hypotheses)) {
      const scores = bySystem.get(name) ?? [];
      scores.push(score);
      bySystem.set(name, scores);
    }
  }
  return Object.fromEntries([...bySystem].map(([name, scores]) => [name, {
    samples: scores.length,
    ...summarizeScores(scores),
  }]));
}

async function evaluateManifest(path) {
  const manifest = object(await readJson(path), path);
  if (!Array.isArray(manifest.samples) || manifest.samples.length === 0) throw new Error("samples must be a nonempty array");

  const root = dirname(path);
  const ids = new Set();
  const groups = new Map();
  const samples = [];
  for (const row of manifest.samples) {
    const { id, durationSeconds, reference, hypotheses, group } = object(row, "sample");
    if (typeof id !== "string" || !id.trim() || ids.has(id)) throw new Error("sample ids must be nonempty and unique");
    ids.add(id);
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error(`${id}: durationSeconds must be positive`);

    if (group !== undefined && (typeof group !== "string" || !group.trim())) throw new Error(`${id}: group must be a nonempty string`);
    const ref = await loadOutput(reference, root, `${id}.reference`, durationSeconds);
    const candidates = Object.entries(object(hypotheses, `${id}.hypotheses`));
    if (candidates.length === 0) throw new Error(`${id}: at least one hypothesis is required`);

    const results = [];
    for (const [system, candidate] of candidates) {
      const output = await loadOutput(candidate, root, `${id}.${system}`, durationSeconds);
      const score = evaluateSample(ref, output, durationSeconds);
      if (!score.wer && !score.der) throw new Error(`${id}.${system} and its reference share no comparable annotation`);
      results.push([system, score]);
    }
    const sample = { id, durationSeconds, group, hypotheses: Object.fromEntries(results) };
    samples.push(sample);
    if (group !== undefined) {
      const members = groups.get(group) ?? [];
      members.push(sample);
      groups.set(group, members);
    }
  }
  return {
    samples,
    systems: summarizeSystems(samples),
    groups: Object.fromEntries([...groups].map(([group, members]) => [group, summarizeSystems(members)])),
  };
}

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--help") {
  console.log("Usage: node scripts/evaluate-transcripts.mjs <manifest.json>");
} else if (argv.length !== 1) {
  console.error("Usage: node scripts/evaluate-transcripts.mjs <manifest.json>");
  process.exitCode = 1;
} else {
  try {
    const report = await evaluateManifest(resolve(argv[0]));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
