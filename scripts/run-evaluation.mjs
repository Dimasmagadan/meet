import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveAnalysisBin, resolveWhisperBin } from "../dist/storage.js";
import { buildWhisperArgs } from "../dist/transcriber.js";
import { parseWhisperJson } from "../dist/whisper-segments.js";
import { computeRmsDb, passesSilenceGate, readPcmSamples } from "../dist/audio-metrics.js";
import { assignSpeakers } from "../dist/diarization.js";
import { Phrasebook } from "../dist/phrasebook.js";
import { DEFAULT_CONFIG } from "../dist/types.js";

const scorer = fileURLToPath(new URL("./evaluate-transcripts.mjs", import.meta.url));
const run = promisify(execFile);
const processOptions = { timeout: 20 * 60_000, maxBuffer: 16 * 1024 * 1024 };

function localPath(root, path, label) {
  if (typeof path !== "string" || !path.trim()) throw new Error(`${label} needs a local path`);
  return resolve(root, path);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf-8"));
}

async function prepareRecipe(recipePath) {
  const root = dirname(recipePath);
  const recipe = await readJson(recipePath);
  if (!Array.isArray(recipe?.samples) || recipe.samples.length === 0) throw new Error("samples must be a nonempty array");
  if (!recipe.systems || typeof recipe.systems !== "object" || Array.isArray(recipe.systems)) {
    throw new Error("systems must be an object");
  }
  const systems = Object.entries(recipe.systems).map(([name, system]) => {
    if (system?.engine === "whisper") {
      const { vocabulary, phrasebook, diarizer } = system;
      if (diarizer !== undefined && !["online", "vbx"].includes(diarizer)) {
        throw new Error(`${name}.diarizer must be online or vbx`);
      }
      return [name, {
        engine: "whisper", diarizer,
        model: localPath(root, system.model, `${name}.model`),
        vocabulary: vocabulary === undefined ? undefined : localPath(root, vocabulary, `${name}.vocabulary`),
        phrasebook: phrasebook === undefined ? undefined : localPath(root, phrasebook, `${name}.phrasebook`),
      }];
    }
    if (["parakeet", "online", "vbx"].includes(system?.engine)) return [name, { engine: system.engine }];
    throw new Error(`${name}.engine must be whisper, parakeet, online, or vbx`);
  });
  const samples = await Promise.all(recipe.samples.map(async ({ id, audio, reference, group, gateSource }) => {
    if (typeof id !== "string" || !id.trim()) throw new Error("sample id must be nonempty");
    const input = localPath(root, audio, `${id}.audio`);
    const annotation = typeof reference === "string" ? await readJson(localPath(root, reference, `${id}.reference`)) : reference;
    if (!annotation || typeof annotation !== "object" || Array.isArray(annotation)) {
      throw new Error(`${id}.reference must be a JSON object or path`);
    }
    for (const key of ["transcriptFile", "diarizationFile"]) {
      if (key in annotation) annotation[key] = localPath(root, annotation[key], `${id}.reference.${key}`);
    }
    if (gateSource !== undefined && (!["mic", "sys"].includes(gateSource) || !Array.isArray(annotation.segments))) {
      throw new Error(`${id}.gateSource requires mic or sys and inline reference segments`);
    }
    await access(input);
    return { id, input, reference: annotation, group, gateSource };
  }));
  if (systems.length === 0 && samples.some(({ gateSource }) => !gateSource)) {
    throw new Error("Without systems, every sample must specify gateSource");
  }
  if (new Set(samples.map(({ id }) => id)).size !== samples.length) throw new Error("sample ids must be unique");
  const phrasebooks = new Map();
  for (const [, system] of systems) {
    if (system.model) await access(system.model);
    if (system.vocabulary) {
      const data = await readJson(system.vocabulary);
      if (!Array.isArray(data?.terms)) throw new Error(`${system.vocabulary} must contain a terms array`);
    }
    if (system.phrasebook && !phrasebooks.has(system.phrasebook)) {
      const data = await readJson(system.phrasebook);
      if (!Array.isArray(data?.replacements)) throw new Error(`${system.phrasebook} must contain a replacements array`);
      phrasebooks.set(system.phrasebook, Phrasebook.load(system.phrasebook));
    }
  }

  const language = recipe.language ?? "ru";
  const prompt = recipe.prompt ?? "";
  if (typeof language !== "string" || !language.trim() || typeof prompt !== "string") {
    throw new Error("language must be nonempty and prompt must be a string");
  }
  return { samples, systems, phrasebooks, config: { ...DEFAULT_CONFIG, language, prompt, vocabularyReload: false } };
}

async function convert(input, output) {
  await run("ffmpeg", ["-nostdin", "-v", "error", "-i", input, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-map_metadata", "-1", "-fflags", "+bitexact", output], processOptions);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output], processOptions);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`${input} produced no usable audio`);
  return duration;
}

async function runWhisper(system, wavPath, outputBase, config, decoded, phrasebooks) {
  const format = system.diarizer ? "json-full" : "json";
  const key = JSON.stringify([system.model, system.vocabulary, format]);
  let raw = decoded.get(key);
  if (!raw) {
    const started = performance.now();
    const args = buildWhisperArgs({ ...config, vocabularyPath: system.vocabulary ?? "" }, {
      modelPath: system.model, inputPath: wavPath, outputBase, format, pass: "final",
    });
    await run(resolveWhisperBin(config), args, processOptions);
    raw = { transcriptFile: outputBase + ".json", wallSeconds: (performance.now() - started) / 1000 };
    decoded.set(key, raw);
  }
  if (!system.phrasebook) return raw;

  const phrasebook = phrasebooks.get(system.phrasebook);
  const transcript = parseWhisperJson(await readJson(raw.transcriptFile));
  const started = performance.now();
  const utterances = transcript.map((segment) => {
    const text = phrasebook.apply(segment.text);
    return { ...segment, text, words: text === segment.text ? segment.words : undefined };
  }).filter(({ text }) => text.trim());
  const wallSeconds = raw.wallSeconds + (performance.now() - started) / 1000;
  const transcriptFile = outputBase + ".phrasebook.json";
  await writeFile(transcriptFile, JSON.stringify({ utterances }));
  return { transcriptFile, wallSeconds };
}

async function runSpeakerAttributedWhisper(system, wavPath, outputBase, config, duration, decoded, phrasebooks) {
  const recognition = await runWhisper(system, wavPath, outputBase, config, decoded, phrasebooks);
  const diarization = await runSystem({ engine: system.diarizer }, wavPath, outputBase + ".diarization", config, duration);
  const segments = (await readJson(diarization.diarizationFile)).segments;
  const raw = await readJson(recognition.transcriptFile);
  const started = performance.now();
  const entries = (raw.utterances ?? parseWhisperJson(raw)).flatMap(({ fromMs, toMs, text, words }) => {
    const end = Math.min(toMs, duration * 1000);
    if (fromMs >= end) return [];
    return [{
      source: "sys", chunkIndex: 1, text,
      chunkSpan: { fromMs, toMs: end },
      words: words?.every((word) => word.fromMs >= fromMs && word.toMs <= end) ? words : undefined,
    }];
  });
  const utterances = assignSpeakers(entries, segments, new Map([[1, { start: 0, end: duration }]]),
    config.diarizationMinOverlap)
    .map(({ text, speaker }) => ({ text, speaker: speaker ?? "Unknown" }));
  const transcriptFile = outputBase + ".attributed.json";
  await writeFile(transcriptFile, JSON.stringify({ utterances }));
  return {
    ...diarization, transcriptFile,
    wallSeconds: recognition.wallSeconds + diarization.wallSeconds + (performance.now() - started) / 1000,
  };
}

async function runSystem(system, wavPath, outputBase, config, duration, decoded, phrasebooks) {
  if (system.engine === "whisper") {
    return system.diarizer
      ? runSpeakerAttributedWhisper(system, wavPath, outputBase, config, duration, decoded, phrasebooks)
      : runWhisper(system, wavPath, outputBase, config, decoded, phrasebooks);
  }
  let candidate;
  const started = performance.now();
  if (system.engine === "parakeet") {
    const { stdout } = await run(resolveAnalysisBin(config), ["transcribe", "--input", wavPath, "--language", config.language], processOptions);
    candidate = { transcriptFile: outputBase + ".json" };
    await writeFile(candidate.transcriptFile, JSON.stringify(JSON.parse(stdout.split("\n", 1)[0])));
  } else {
    const flags = system.engine === "vbx" ? ["--offline"] : [];
    const { stdout } = await run(resolveAnalysisBin(config), ["diarize", "--input", wavPath, ...flags], processOptions);
    const raw = JSON.parse(stdout.split("\n", 1)[0]);
    if (!Array.isArray(raw.segments)) throw new Error("AudioAnalysis returned no segments array");
    // Model padding can put a boundary beyond the input WAV.
    const segments = raw.segments
      .map(({ start, end, speaker }) => ({ start: Math.max(0, start), end: Math.min(end, duration), speaker }))
      .filter(({ start, end }) => start < end);
    candidate = { diarizationFile: outputBase + ".json" };
    await writeFile(candidate.diarizationFile, JSON.stringify({ segments }));
  }
  return { ...candidate, wallSeconds: (performance.now() - started) / 1000 };
}

async function evaluateSilenceGate(wavPath, { gateSource, reference }, config) {
  const wav = await readFile(wavPath);
  if (wav.toString("ascii", 36, 40) !== "data") throw new Error(`${wavPath} lacks a standard PCM WAV header`);
  const pcm = readPcmSamples(wav);
  const sampleRate = 16000;
  for (const segment of reference.segments) {
    if (!Number.isFinite(segment?.start) || !Number.isFinite(segment?.end) ||
      segment.start < 0 || segment.end <= segment.start || segment.end > (pcm.length + 1) / sampleRate) {
      throw new Error(`${wavPath}: invalid silence-gate reference interval`);
    }
  }
  const windowSize = sampleRate * DEFAULT_CONFIG.chunkDurationSeconds;
  const accepted = [];
  let noSpeechWindows = 0;
  let admittedNoSpeechWindows = 0;
  for (let offset = 0; offset < pcm.length; offset += windowSize) {
    const window = pcm.subarray(offset, offset + windowSize);
    const start = offset / sampleRate;
    const end = (offset + window.length) / sampleRate;
    const audible = passesSilenceGate(computeRmsDb(window), gateSource, config, window);
    if (audible) accepted.push({ start, end });
    if (reference.segments.some((speech) => speech.start < end && start < speech.end)) continue;
    noSpeechWindows++;
    if (audible) admittedNoSpeechWindows++;
  }
  const shortTurns = reference.segments.filter(({ start, end }) => end - start <= 1);
  const missedShortTurns = shortTurns.filter(({ start, end }) =>
    !accepted.some((window) => window.start < end && start < window.end)).length;
  return { source: gateSource, shortTurns: shortTurns.length, missedShortTurns, noSpeechWindows, admittedNoSpeechWindows };
}

async function main(recipePath, outputDir) {
  const { samples, systems, phrasebooks, config } = await prepareRecipe(recipePath);
  await mkdir(outputDir);
  const results = [];
  const silenceGate = [];
  for (const [index, sample] of samples.entries()) {
    const wavPath = join(outputDir, `sample-${index + 1}.wav`);
    const durationSeconds = await convert(sample.input, wavPath);
    const hypotheses = [];
    const decoded = new Map();
    for (const [systemIndex, [name, system]] of systems.entries()) {
      console.error(`[${index + 1}/${samples.length}] ${sample.id} · ${name}`);
      try {
        const outputBase = join(outputDir, `sample-${index + 1}-system-${systemIndex + 1}`);
        hypotheses.push([name, await runSystem(system, wavPath, outputBase, config, durationSeconds, decoded, phrasebooks)]);
      } catch (error) {
        throw new Error(`${sample.id} / ${name}: ${error.message}`);
      }
    }
    if (sample.gateSource) silenceGate.push({ id: sample.id, ...(await evaluateSilenceGate(wavPath, sample, config)) });
    results.push({
      id: sample.id, durationSeconds, group: sample.group,
      reference: sample.reference, hypotheses: Object.fromEntries(hypotheses),
    });
  }
  const manifest = join(outputDir, "manifest.json");
  await writeFile(manifest, JSON.stringify({
    language: config.language,
    prompt: config.prompt,
    systems: Object.fromEntries(systems),
    samples: results,
  }, null, 2));
  const scores = systems.length
    ? JSON.parse((await run(process.execPath, [scorer, manifest], processOptions)).stdout)
    : {};
  const report = join(outputDir, "report.json");
  await writeFile(report, JSON.stringify({
    ...scores,
    ...(silenceGate.length > 0 ? { silenceGate } : {}),
  }, null, 2) + "\n");
  console.log(report);
}

const args = process.argv.slice(2);
if (args.length !== 2) {
  const help = args.length === 1 && args[0] === "--help";
  (help ? console.log : console.error)("Usage: node scripts/run-evaluation.mjs <recipe.json> <new-output-directory>");
  process.exitCode = help ? 0 : 1;
} else {
  try {
    await main(resolve(args[0]), resolve(args[1]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
