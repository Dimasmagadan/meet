import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

async function fetchPublic(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
  return response;
}

async function prepare(outputDir, holdout) {
  const dataset = "bonlime/golos-test";
  const groups = ["crowd", "farfield"];
  const samplesPerGroup = 6;
  const offset = holdout ? 6 : 0;
  const results = await Promise.all(groups.map(async (group) => {
    const params = new URLSearchParams({
      dataset, config: group, split: "test", offset: String(offset), length: String(samplesPerGroup),
    });
    const response = await fetchPublic(`https://datasets-server.huggingface.co/rows?${params}`);
    const { rows } = await response.json();
    if (!Array.isArray(rows) || rows.length !== samplesPerGroup) throw new Error(`Missing rows for ${group}`);
    return rows.map(({ row_idx: index, row }, position) => {
      if (index !== offset + position || typeof row?.audio?.[0]?.src !== "string" || typeof row.text !== "string") {
        throw new Error(`Unexpected row in ${group}: ${position}`);
      }
      const id = `${group}-${index}`;
      return {
        audioUrl: row.audio[0].src,
        sample: { id, group, audio: `${id}.wav`, reference: { utterances: [{ text: row.text }] } },
      };
    });
  }));

  await mkdir(outputDir);
  const samples = [];
  for (const { audioUrl, sample } of results.flat()) {
    const response = await fetchPublic(audioUrl);
    await writeFile(join(outputDir, sample.audio), Buffer.from(await response.arrayBuffer()));
    samples.push(sample);
  }
  const modelDir = join(homedir(), ".meet", "models");
  const recipe = {
    dataset,
    language: "ru",
    samples,
    systems: {
      medium: { engine: "whisper", model: join(modelDir, "ggml-medium.bin") },
      turbo: { engine: "whisper", model: join(modelDir, "ggml-large-v3-turbo-q5_0.bin") },
      parakeet: { engine: "parakeet" },
    },
  };
  if (holdout) {
    const vocabulary = "pilot-vocabulary.json";
    const terms = ["Афина", "Джой", "Салют", "АПЛ", "Манчестер Юнайтед", "Тоттенхэм", "Григорий Р", "Ильвир"];
    await writeFile(join(outputDir, vocabulary), JSON.stringify({ terms }));
    recipe.systems.mediumVocabulary = { ...recipe.systems.medium, vocabulary };
  }
  const file = join(outputDir, "recipe.json");
  await writeFile(file, JSON.stringify(recipe, null, 2));
  console.log(file);
}

const args = process.argv.slice(2);
const holdout = args[1] === "--holdout";
if ((args.length !== 1 && !(args.length === 2 && holdout)) || args[0] === "--help") {
  console.log("Usage: node scripts/prepare-golos-pilot.mjs <new-output-directory> [--holdout]");
  process.exitCode = args[0] === "--help" ? 0 : 1;
} else {
  try {
    await prepare(resolve(args[0]), holdout);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
