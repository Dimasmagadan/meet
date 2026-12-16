import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseReference } from "./ami-reference.mjs";

const run = promisify(execFile);
const meetings = ["IS1009a", "ES2004a", "TS3003a", "EN2002a"];
const windowStarts = [60, 120, 180];
const windowSeconds = 60;

async function prepare(inputDir, outputDir) {
  await mkdir(outputDir);
  const samples = [];
  for (const meeting of meetings) {
    const input = join(inputDir, `${meeting}.wav`);
    const turns = parseReference(await readFile(join(inputDir, `${meeting}.rttm`), "utf-8"), meeting);
    const { stdout } = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", input]);
    if (!(Number(stdout) >= windowStarts.at(-1) + windowSeconds)) {
      throw new Error(`${input} is too short for the pilot windows`);
    }
    for (const start of windowStarts) {
      const id = `${meeting}-${start}s`;
      const audio = `${id}.wav`;
      await run("ffmpeg", ["-nostdin", "-v", "error", "-ss", String(start), "-i", input, "-t", String(windowSeconds),
        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", join(outputDir, audio)]);
      const segments = turns
        .map((turn) => ({ speaker: turn.speaker, start: Math.max(0, turn.start - start), end: Math.min(windowSeconds, turn.end - start) }))
        .filter((turn) => turn.start < turn.end);
      if (segments.length === 0) throw new Error(`${id} has no reference speech`);
      samples.push({ id, group: meeting, audio, reference: { segments } });
    }
  }
  const recipe = join(outputDir, "recipe.json");
  await writeFile(recipe, JSON.stringify({
    systems: { online: { engine: "online" }, vbx: { engine: "vbx" } },
    samples,
  }, null, 2));
  console.log(recipe);
}

const args = process.argv.slice(2);
if (args.length !== 2) {
  const help = args.length === 1 && args[0] === "--help";
  (help ? console.log : console.error)("Usage: node scripts/prepare-ami-pilot.mjs <AMI-input-directory> <new-output-directory>");
  process.exitCode = help ? 0 : 1;
} else {
  try {
    await prepare(resolve(args[0]), resolve(args[1]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
