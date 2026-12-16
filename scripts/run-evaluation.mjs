import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resolveAnalysisBin, resolveWhisperBin } from "../dist/storage.js";
import { buildWhisperArgs } from "../dist/transcriber.js";
import { parseWhisperJson } from "../dist/whisper-segments.js";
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
      const { vocabulary, phrasebook } = system;
      return [name, {
        engine: "whisper",
        model: localPath(root, system.model, `${name}.model`),
        vocabulary: vocabulary === undefined ? undefined : localPath(root, vocabulary, `${name}.vocabulary`),
        phrasebook: phrasebook === undefined ? undefined : localPath(root, phrasebook, `${name}.phrasebook`),
      }];
    }
    if (["parakeet", "online", "vbx"].includes(system?.engine)) return [name, { engine: system.engine }];
    throw new Error(`${name}.engine must be whisper, parakeet, online, or vbx`);
  });
  if (systems.length === 0) throw new Error("at least one system is required");
  const samples = await Promise.all(recipe.samples.map(async ({ id, audio, reference, group }) => {
    if (typeof id !== "string" || !id.trim()) throw new Error("sample id must be nonempty");
    const input = localPath(root, audio, `${id}.audio`);
    const annotation = typeof reference === "string" ? await readJson(localPath(root, reference, `${id}.reference`)) : reference;
    if (!annotation || typeof annotation !== "object" || Array.isArray(annotation)) {
      throw new Error(`${id}.reference must be a JSON object or path`);
    }
    for (const key of ["transcriptFile", "diarizationFile"]) {
      if (key in annotation) annotation[key] = localPath(root, annotation[key], `${id}.reference.${key}`);
    }
    await access(input);
    return { id, input, reference: annotation, group };
  }));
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
  await run("ffmpeg", ["-nostdin", "-v", "error", "-i", input, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", output], processOptions);
  const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output], processOptions);
  const duration = Number(stdout.trim());
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`${input} produced no usable audio`);
  return duration;
}

async function runWhisper(system, wavPath, outputBase, config, decoded, phrasebooks) {
  const key = JSON.stringify([system.model, system.vocabulary]);
  let raw = decoded.get(key);
  if (!raw) {
    const started = performance.now();
    const args = buildWhisperArgs({ ...config, vocabularyPath: system.vocabulary ?? "" }, {
      modelPath: system.model, inputPath: wavPath, outputBase, format: "json", pass: "final",
    });
    await run(resolveWhisperBin(config), args, processOptions);
    raw = { transcriptFile: outputBase + ".json", wallSeconds: (performance.now() - started) / 1000 };
    decoded.set(key, raw);
  }
  if (!system.phrasebook) return raw;

  const phrasebook = phrasebooks.get(system.phrasebook);
  const transcript = parseWhisperJson(await readJson(raw.transcriptFile));
  const started = performance.now();
  const utterances = transcript.map(({ text }) => ({ text: phrasebook.apply(text) })).filter(({ text }) => text.trim());
  const wallSeconds = raw.wallSeconds + (performance.now() - started) / 1000;
  const transcriptFile = outputBase + ".phrasebook.json";
  await writeFile(transcriptFile, JSON.stringify({ utterances }));
  return { transcriptFile, wallSeconds };
}

async function runSystem(system, wavPath, outputBase, config, duration, decoded, phrasebooks) {
  if (system.engine === "whisper") return runWhisper(system, wavPath, outputBase, config, decoded, phrasebooks);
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

async function main(recipePath, outputDir) {
  const { samples, systems, phrasebooks, config } = await prepareRecipe(recipePath);
  await mkdir(outputDir);
  const results = [];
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
  const { stdout } = await run(process.execPath, [scorer, manifest], processOptions);
  const report = join(outputDir, "report.json");
  await writeFile(report, stdout);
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
