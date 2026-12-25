import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { makeWavHeader, readPcmSamples } from "../dist/audio-metrics.js";
import { runEmbedder } from "../dist/live-speakers.js";
import { isValidEmbedding } from "../dist/speaker-registry.js";
import { DEFAULT_CONFIG } from "../dist/types.js";
import { evaluateRegistryThresholds } from "./evaluate-ami-registry.mjs";

const rate = 16000;
const targetSeconds = 5;

function exclusiveRanges(segments, speaker) {
  const edges = [...new Set(segments.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
  const runs = [];
  for (const [index, start] of edges.slice(0, -1).entries()) {
    const end = edges[index + 1];
    const active = new Set(segments.filter((turn) => turn.start < end && start < turn.end).map((turn) => turn.speaker));
    if (active.size !== 1 || !active.has(speaker)) continue;
    const previous = runs.at(-1);
    if (previous?.end === start) previous.end = end;
    else runs.push({ start, end });
  }
  return runs.filter(({ start, end }) => end - start >= 0.25);
}

async function embed(sample, root, wave, speaker) {
  const pcm = readPcmSamples(await readFile(resolve(root, sample.audio)));
  const runs = exclusiveRanges(sample.reference.segments, speaker);
  let remaining = targetSeconds * rate;
  const buffers = [];
  const intervals = [];
  for (const { start, end } of runs) {
    const first = Math.round(start * rate);
    const last = Math.min(Math.round(end * rate), first + remaining, pcm.length);
    if (first >= last) continue;
    buffers.push(Buffer.from(pcm.buffer, pcm.byteOffset + first * 2, (last - first) * 2));
    intervals.push({ start: first / rate, end: last / rate });
    remaining -= last - first;
    if (remaining === 0) break;
  }
  const bytes = buffers.reduce((sum, buffer) => sum + buffer.length, 0);
  if (bytes < 2 * rate * 2) throw new Error(`${sample.id}/${speaker} has less than two seconds of exclusive speech`);
  await writeFile(wave, Buffer.concat([makeWavHeader(bytes, rate, 1, 16), ...buffers]));
  const embedding = await runEmbedder({ ...DEFAULT_CONFIG, lowerProcessPriority: false }, wave);
  if (!isValidEmbedding(embedding)) throw new Error(`${sample.id}/${speaker} returned no valid embedding`);
  return { speaker: `${sample.group}/${speaker}`, meeting: sample.id, intervals, embedding };
}

async function main(recipePath) {
  const root = dirname(recipePath);
  const { samples } = JSON.parse(await readFile(recipePath, "utf8"));
  const temp = await mkdtemp(join(tmpdir(), "meet-pears-registry-"));
  const wave = join(temp, "speech.wav");
  try {
    const enrollment = [];
    const probes = [];
    for (const group of ["04", "22", "23"]) {
      const intro = samples.find(({ id }) => id === `pears${group}-030`);
      const discussion = samples.find(({ id }) => id === `pears${group}-${group === "23" ? "390" : "600"}`);
      if (!intro || !discussion) throw new Error(`Missing enrollment or discussion clip for session ${group}`);
      enrollment.push(await embed(intro, root, wave, "N"));
      const voices = [];
      for (const speaker of ["N", "C", "R"]) voices.push(await embed(discussion, root, wave, speaker));
      probes.push([discussion.id, voices]);
    }
    const metadata = ({ speaker, meeting, intervals }) => ({ speaker, meeting, intervals });
    console.log(JSON.stringify({
      enrollment: enrollment.map(metadata),
      probes: probes.flatMap(([, voices]) => voices.map(metadata)),
      thresholds: evaluateRegistryThresholds(enrollment, probes, { hideEnrolledVoices: false }),
    }, null, 2));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (process.argv.length !== 3 || process.argv[2] === "--help") {
  console.log("Usage: node scripts/evaluate-pears-registry.mjs <pears-recipe.json>");
  process.exitCode = process.argv[2] === "--help" ? 0 : 1;
} else {
  try {
    await main(resolve(process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
