import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { LiveSpeakerLabeler, runEmbedder } from "../dist/live-speakers.js";
import {
  applyRegistryToSpeakers, cosineSimilarity, emptyRegistry, isValidEmbedding, registerSpeaker,
} from "../dist/speaker-registry.js";
import { DEFAULT_CONFIG } from "../dist/types.js";
import { parseReference } from "./ami-reference.mjs";

const run = promisify(execFile);
const series = ["IS1009", "ES2004", "TS3003", "EN2002"];
const thresholds = [0.65, 0.7, 0.75, 0.8, 0.85];
const backend = "diarizer-manager";
const config = { ...DEFAULT_CONFIG, lowerProcessPriority: false };
const cutoff = 240;

function longestExclusiveTurns(turns) {
  const active = new Map();
  const edges = turns.filter(({ start }) => start < cutoff).flatMap(({ speaker, start, end }) => [
    { speaker, time: start, delta: 1 }, { speaker, time: Math.min(end, cutoff), delta: -1 },
  ]).sort((a, b) => a.time - b.time);
  const runs = [];
  let previous = 0;
  for (const { speaker, time, delta } of edges) {
    if (time > previous && active.size === 1) {
      const [soleSpeaker] = active.keys();
      const last = runs.at(-1);
      if (last?.speaker === soleSpeaker && last.end === previous) last.end = time;
      else runs.push({ speaker: soleSpeaker, start: previous, end: time });
    }
    const count = (active.get(speaker) ?? 0) + delta;
    if (count === 0) active.delete(speaker);
    else active.set(speaker, count);
    previous = time;
  }
  const best = new Map();
  for (const turn of runs.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start)) {
    if (turn.end - turn.start >= 3 && !best.has(turn.speaker)) {
      best.set(turn.speaker, { ...turn, end: Math.min(turn.end, turn.start + 12) });
    }
  }
  return [...best.values()].sort((a, b) => a.speaker.localeCompare(b.speaker));
}

async function embedMeeting(inputDir, wav, meeting) {
  const input = join(inputDir, `${meeting}.wav`);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input]);
  if (!(Number(stdout) >= cutoff)) throw new Error(`${input} needs at least ${cutoff} seconds of audio`);
  const turns = parseReference(await readFile(join(inputDir, `${meeting}.rttm`), "utf-8"), meeting);
  const samples = [];
  for (const turn of longestExclusiveTurns(turns)) {
    await run("ffmpeg", ["-nostdin", "-v", "error", "-y", "-ss", String(turn.start), "-i", input, "-t", String(turn.end - turn.start),
      "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav]);
    const embedding = await runEmbedder(config, wav);
    if (!isValidEmbedding(embedding)) throw new Error(`${meeting}/${turn.speaker} returned no valid embedding`);
    samples.push({ ...turn, meeting, embedding });
  }
  return samples;
}

function makeRegistry(enrollment, excluded) {
  const registry = emptyRegistry();
  for (const { embedding, speaker, meeting } of enrollment) {
    if (speaker === excluded) continue;
    registerSpeaker(embedding, meeting, registry, backend).id = speaker;
  }
  return registry;
}

function counters() {
  return { correct: 0, rejectedKnown: 0, wrongKnown: 0, rejectedUnknown: 0, acceptedUnknown: 0 };
}

function record(counts, expected, actual) {
  if (expected === null) counts[actual === null ? "rejectedUnknown" : "acceptedUnknown"]++;
  else if (actual === null) counts.rejectedKnown++;
  else counts[actual === expected ? "correct" : "wrongKnown"]++;
}

export function evaluateRegistryThresholds(enrollment, meetings, { hideEnrolledVoices = true } = {}) {
  return thresholds.map((threshold) => {
    const live = counters();
    const final = counters();
    for (const [meeting, probes] of meetings) {
      for (const excluded of hideEnrolledVoices ? [undefined, ...probes.map(({ speaker }) => speaker)] : [undefined]) {
        const registry = makeRegistry(enrollment, excluded);
        const enrolled = new Set(registry.speakers.map(({ id }) => id));
        const embeddings = new Map(probes.map(({ speaker, embedding }) => [speaker, embedding]));
        const { speakerMeta } = applyRegistryToSpeakers(embeddings, meeting, structuredClone(registry), threshold, backend);
        for (const { speaker, embedding } of probes) {
          if (excluded !== undefined && excluded !== speaker) continue;
          const expected = enrolled.has(speaker) ? speaker : null;
          const label = new LiveSpeakerLabeler(registry, threshold).identify("sys", embedding);
          const match = speakerMeta.get(speaker);
          record(live, expected, label?.globalSpeakerId ?? null);
          record(final, expected, match && !match.fresh ? match.globalSpeakerId : null);
        }
      }
    }
    return { threshold, live, final };
  });
}

async function main(inputDir) {
  const temp = await mkdtemp(join(tmpdir(), "meet-ami-registry-"));
  try {
    const sessions = new Map();
    for (const id of series) {
      for (const suffix of ["a", "b"]) {
        const meeting = id + suffix;
        sessions.set(meeting, await embedMeeting(inputDir, join(temp, "sample.wav"), meeting));
        console.error(`${meeting}: ${sessions.get(meeting).length} speech samples`);
      }
    }
    const enroll = [...sessions].filter(([meeting]) => meeting.endsWith("a")).flatMap(([, samples]) => samples);
    const known = new Set(enroll.map(({ speaker }) => speaker));
    const probes = [...sessions].filter(([meeting]) => meeting.endsWith("b"))
      .map(([meeting, samples]) => [meeting, samples.filter(({ speaker }) => known.has(speaker))]);
    if (new Set(enroll.map(({ speaker }) => speaker)).size !== enroll.length ||
        probes.some(([, samples]) => samples.length === 0)) throw new Error("Unexpected AMI speaker partition");
    const stripEmbedding = ({ embedding, ...metadata }) => metadata;
    const probeScores = probes.flatMap(([, samples]) => samples.map(({ embedding, ...metadata }) => {
      const correct = enroll.find(({ speaker }) => speaker === metadata.speaker);
      const otherScores = enroll.filter(({ speaker }) => speaker !== metadata.speaker)
        .map((candidate) => cosineSimilarity(embedding, candidate.embedding));
      return { ...metadata, sameSpeakerScore: cosineSimilarity(embedding, correct.embedding), bestOtherScore: Math.max(...otherScores) };
    }));
    console.log(JSON.stringify({
      enrollment: enroll.map(stripEmbedding),
      probes: probeScores,
      thresholds: evaluateRegistryThresholds(enroll, probes),
    }, null, 2));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] === "--help") {
    const help = args.length === 1;
    (help ? console.log : console.error)("Usage: node scripts/evaluate-ami-registry.mjs <AMI-input-directory>");
    process.exitCode = help ? 0 : 1;
  } else {
    try {
      await main(resolve(args[0]));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
