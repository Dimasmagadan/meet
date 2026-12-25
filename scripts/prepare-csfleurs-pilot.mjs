import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

async function fetchPublic(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
  if (!response.ok) throw new Error(`${new URL(url).hostname}: HTTP ${response.status}`);
  return response;
}

async function prepare(outputDir) {
  const dataset = "YapayNet/cs-fleurs-tagged";
  const count = 12;
  const query = new URLSearchParams({ dataset, config: "default", split: "test", offset: "0", length: String(count) });
  const { rows } = await (await fetchPublic(`https://datasets-server.huggingface.co/rows?${query}`)).json();
  if (rows?.length !== count || rows.some(({ row_idx, row }, index) => row_idx !== index ||
    row?.language_pair !== "rus-eng" || row.matrix_language !== "rus" ||
    !row.text_plain?.trim() || !row.embedded_words?.length || !row.audio?.[0]?.src)) {
    throw new Error("Expected 12 Russian-English test rows with Russian as the matrix language");
  }

  await mkdir(outputDir);
  const samples = [];
  for (const { row_idx, row } of rows) {
    const id = `rus-eng-${row_idx}`;
    const audio = id + ".wav";
    const source = await fetchPublic(row.audio[0].src);
    await writeFile(join(outputDir, audio), Buffer.from(await source.arrayBuffer()));
    samples.push({ id, audio, reference: { utterances: [{ text: row.text_plain }] } });
  }
  const modelDir = join(homedir(), ".meet", "models");
  const systems = {
    medium: { engine: "whisper", model: join(modelDir, "ggml-medium.bin") },
    turbo: { engine: "whisper", model: join(modelDir, "ggml-large-v3-turbo-q5_0.bin") },
    parakeet: { engine: "parakeet" },
  };
  const path = join(outputDir, "recipe.json");
  await writeFile(path, JSON.stringify({ dataset, language: "ru", samples, systems }, null, 2) + "\n");
  console.log(path);
}

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === "--help") {
  console.log("Usage: node scripts/prepare-csfleurs-pilot.mjs <new-output-directory>");
  process.exitCode = args[0] === "--help" ? 0 : 1;
} else {
  try {
    await prepare(resolve(args[0]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
