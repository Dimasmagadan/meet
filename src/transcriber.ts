import { execFile } from "node:child_process";
import { readFile, unlink, writeFile } from "node:fs/promises";
import type { Config, TranscribeOptions } from "./types.js";
import { readPcmSamples, computeRmsDb, computePeakDb, passesSilenceGate, type AudioMetrics } from "./audio-metrics.js";
import { getPhrasebook } from "./phrasebook.js";
import { getVocabulary } from "./vocabulary.js";
import { resolveWhisperBin, resolveModelPath } from "./storage.js";
import { applyQoS } from "./process-priority.js";
import { parseWhisperJson, type WhisperSegment } from "./whisper-segments.js";
import { MIC_OR_SYS_CHUNK_RE } from "./regex-utils.js";

export interface TranscribeResult {
  chunkIndex: number;
  source: "mic" | "sys";
  text: string;
  metrics?: AudioMetrics;
  decoderEmpty?: boolean;
  segments?: WhisperSegment[];
}

// Stock-phrase patterns are anchored to their hallucination usage — whole
// sentence or leading-label forms — never bare substrings (P2-1,
// SPEC_SAFETY_NET_2026-10-31 §4.1): a bare /корректор/ deleted «Корректор
// проверил текст договора, всё в порядке», and a bare prompt-echo pattern
// deleted «Это была консультация, обсудили вопросы и ответы по проекту».
// The dominance rule in isNoiseDominant is the other half of the fix: even a
// matching sentence is only dropped when the matched noise dominates it.
const HALLUCINATION_PATTERNS: RegExp[] = [
  /^редактор\s+субтитров/i,
  /^корректор[.,!:]?\s*/i,
  // Credits line garbled with a name in front of the role: «Семкин Корректор
  // А. Егорова». The single-letter-initial tail keeps it off real prose —
  // «Корректор проверил текст договора» has no initial after the role, and
  // the dominance rule below still protects any partial overlap. Lookbehind
  // instead of \b: JS \b never fires next to Cyrillic (non-\w chars).
  /(?<![а-яёa-z])корректор\s+[а-яё]\.\s*[а-яё]+/i,
  /^субтитры?\s+(выполнил|делал|сделал|сделала|создавал|создала)/i,
  // Whole-sentence outro form only — real speech keeps other words around the
  // phrase, which the whole-sentence anchor preserves. (No \b — Cyrillic.)
  /^продолжение\s+следует[.!?…]*$/i,
  /технические\s+работы/i,
  /^просим\s+прощения/i,
  /канал\s+обновлен/i,
  /^подписывайтесь/i,
  /^благодарим\s+за\s+просмотр/i,
  /^спасибо\s+за\s+просмотр/i,
  /^смотрите\s+(полное\s+видео\s+)?на\s+(нашем\s+)?канале/i,
  /^приятного\s+просмотра/i,
  /^оставайтесь\s+с\s+нами/i,
  // Whisper prompt echo — the model repeating the --prompt string back as
  // its own sentence.
  /^встреча\s+на\s+русском\s+языке/i,
  /^разговор\s+на\s+русском\s+языке/i,
  /^консультация[,.]?\s+(обсуждение[,.]?\s+)?вопросы\s+и\s+ответы/i,
  /^обсуждение[,.]?\s+вопросы\s+и\s+ответы/i,
  // Bare /лайк/, /комментарий/, /подписка/ used to match those words in any
  // context — including legitimate business text ("добавь комментарий к
  // задаче", "оформили подписку на сервис"). Restricted to the actual
  // YouTube/streaming-outro phrasing whisper hallucinates, so a real meeting
  // discussing comments/subscriptions survives.
  /(ставь|поставь|стави)(те)?\s+лайк/i,
  /оставляйте?\s+комментари/i,
  /пишите\s+комментари(и|ях)\s+(ниже|под)/i,
  /оформ(ляйте|ите)\s+подписку/i,
  /не\s+забудьте\s+подписаться/i,
];

const NOISE_TOKENS: RegExp[] = [
  /\[[^\]]*\]/g,
  /\([^)]*\)/g,
  /[♪♫]/g,
];

// A sentence with a hallucination-pattern match is dropped only when the
// matched noise dominates it: after removing all matches fewer than 2 content
// words remain, or the matches cover ≥ 60% of the sentence's non-space
// characters (P2-1, SPEC_SAFETY_NET_2026-10-31 §4.1).
const NOISE_COVERAGE_THRESHOLD = 0.6;

// Function words that don't count as content. Deliberately compact — it only
// has to distinguish "a real sentence remains after the stock phrase" from
// "the stock phrase was the whole utterance".
const RU_STOPWORDS = new Set([
  "и", "в", "во", "не", "что", "он", "на", "я", "с", "со", "как", "а", "то",
  "все", "она", "так", "его", "но", "да", "ты", "к", "у", "же", "вы", "за",
  "бы", "по", "только", "ее", "мне", "было", "вот", "от", "меня", "еще",
  "ещё", "нет", "о", "из", "ему", "теперь", "когда", "даже", "ну", "ли",
  "если", "уже", "или", "ни", "быть", "был", "была", "были", "до", "вас",
  "нее", "ней", "для", "мы", "тебя", "их", "чем", "сам", "чтоб", "чтобы",
  "без", "будто", "раз", "тоже", "себе", "под", "будет", "будут", "ж",
  "тогда", "кто", "этот", "это", "эта", "эти", "того", "этого", "потому",
  "какой", "совсем", "ним", "здесь", "этом", "один", "одна", "почти", "мой",
  "моя", "тем", "сейчас", "куда", "зачем", "всех", "никогда", "можно", "при",
  "наконец", "два", "об", "другой", "хоть", "после", "над", "больше", "тот",
  "через", "эти", "нас", "про", "всего", "них", "какая", "много", "разве",
  "три", "эту", "впрочем", "хорошо", "свою", "этой", "перед", "иногда",
  "лучше", "чуть", "том", "нельзя", "такой", "им", "более", "всегда",
  "конечно", "всю", "между", "наш", "наша", "наше", "наши", "ваш", "ваша",
  "ваше", "ваши", "твой", "твоя", "свой", "своя", "есть", "весь", "вся",
]);

function contentWordCount(text: string): number {
  let count = 0;
  for (const token of text.split(/\s+/)) {
    const word = token.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase().replace(/ё/g, "е");
    if (word.length >= 2 && !RU_STOPWORDS.has(word)) count++;
  }
  return count;
}

export function isNoiseDominant(sentence: string): boolean {
  if (!HALLUCINATION_PATTERNS.some((p) => p.test(sentence))) return false;

  // Fresh global regexes per call: .test() on a /g/ regex would carry
  // lastIndex state between sentences.
  let remaining = sentence;
  for (const p of HALLUCINATION_PATTERNS) {
    remaining = remaining.replace(new RegExp(p.source, p.flags.includes("g") ? p.flags : p.flags + "g"), " ");
  }

  const before = sentence.replace(/\s/g, "").length;
  const after = remaining.replace(/\s/g, "").length;
  const coverage = before > 0 ? (before - after) / before : 1;
  return contentWordCount(remaining) < 2 || coverage >= NOISE_COVERAGE_THRESHOLD;
}

export function cleanText(raw: string): string {
  let text = raw;

  for (const re of NOISE_TOKENS) {
    text = text.replace(re, "");
  }

  text = text.replace(/\s+/g, " ").trim();

  text = text.replace(/(\S+)(\s+\1){2,}/g, "$1");

  text = text.replace(/\.{4,}/g, "...");
  text = text.replace(/—\s*(—\s*){2,}/g, "—");

  // P2-1: patterns used to delete every sentence they appeared in. A sentence
  // is now dropped only when the matched noise dominates it.
  //
  // Whole-text check first: the splitter below cuts at every [.!?] — mid-line
  // initials («Семкин Корректор А. Егорова») and bare trailing ellipses
  // («Продолжение следует...») shatter a single hallucination line into
  // fragments that individually fail the per-sentence dominance rule. When
  // nothing but the hallucination (+ at most one stray content word) remains,
  // the chunk dies in one piece; mixed chunks fall through to per-sentence.
  if (HALLUCINATION_PATTERNS.some((p) => p.test(text))) {
    let remaining = text;
    for (const p of HALLUCINATION_PATTERNS) {
      remaining = remaining.replace(new RegExp(p.source, p.flags.includes("g") ? p.flags : p.flags + "g"), " ");
    }
    if (contentWordCount(remaining) < 2) return "";
  }
  const sentences = text.split(/(?<=[.!?])\s*/);
  if (sentences.some((l) => HALLUCINATION_PATTERNS.some((p) => p.test(l)))) {
    text = sentences.filter((l) => !isNoiseDominant(l)).join(" ");
  }

  text = text.replace(/\s+/g, " ").trim();

  if (text.length < 2) return "";

  return text;
}

export interface WhisperArgsOptions {
  modelPath: string;
  inputPath: string;
  outputBase: string;
  format: "txt" | "json" | "json-full";
  pass: "live" | "final";
  noTimestamps?: boolean;
  attendees?: string[];
}

export function buildWhisperArgs(config: Config, opts: WhisperArgsOptions): string[] {
  const isFinal = opts.pass === "final";
  const args = [
    "-m", opts.modelPath,
    "-l", config.language,
    "-f", opts.inputPath,
    opts.format === "txt" ? "-otxt" : opts.format === "json-full" ? "-ojf" : "-oj",
    "-of", opts.outputBase,
    "--suppress-nst",
    "-sow",
    "--max-len", "300",
    "--entropy-thold", String(isFinal ? config.finalEntropyThreshold : config.whisperEntropyThreshold),
    "--logprob-thold", String(isFinal ? config.finalLogprobThreshold : config.whisperLogprobThreshold),
    "--no-speech-thold", String(isFinal ? config.finalNoSpeechThreshold : config.whisperNoSpeechThreshold),
    "--no-prints",
    "--prompt", config.prompt + getVocabulary(config).toPromptSuffix(config.prompt, undefined, opts.attendees),
  ];

  if (opts.noTimestamps) {
    args.push("--no-timestamps");
  }
  if (isFinal) {
    if (config.finalBeamSize > 0) args.push("--beam-size", String(config.finalBeamSize));
    if (config.finalBestOf > 0) args.push("--best-of", String(config.finalBestOf));
  }

  return args;
}

function normalizeWav(wavBuffer: Buffer, targetDb: number = -3.0): Buffer {
  const samples = readPcmSamples(wavBuffer);
  if (samples.length === 0) return wavBuffer;

  const peak = computePeakDb(samples);
  if (peak === -Infinity) return wavBuffer;

  const gainDb = targetDb - peak;
  const gain = Math.pow(10, gainDb / 20);
  const clampedGain = Math.min(gain, 10.0);

  const out = Buffer.from(wavBuffer);
  const dataOffset = 44;
  for (let i = 0; i < samples.length; i++) {
    let s = Math.round(samples[i] * clampedGain);
    if (s > 32767) s = 32767;
    if (s < -32768) s = -32768;
    out.writeInt16LE(s, dataOffset + i * 2);
  }
  return out;
}

export async function transcribeChunk(
  wavPath: string,
  config: Config,
  chunkIndex: number,
  source: "mic" | "sys",
  options?: TranscribeOptions
): Promise<TranscribeResult> {
  const wavBuffer = await readFile(wavPath);

  const rawSamples = readPcmSamples(wavBuffer);
  const rawRmsDb = computeRmsDb(rawSamples);
  const rawPeakDb = computePeakDb(rawSamples);
  const metrics: AudioMetrics = { rmsDb: rawRmsDb, peakDb: rawPeakDb };

  if (!passesSilenceGate(rawRmsDb, source, config, rawSamples)) {
    return { chunkIndex, source, text: "", metrics };
  }

  let transcribeBuffer: Buffer = wavBuffer;
  let didNormalize = false;
  if (config.normalizeForWhisper) {
    const isQuietMic = source === "mic" && rawRmsDb < (config.micRmsThresholdDb + 10);
    if (!isQuietMic) {
      transcribeBuffer = normalizeWav(wavBuffer) as Buffer;
      didNormalize = true;
    }
  }

  const modelPath = options?.modelPath
    ?? resolveModelPath(config, options?.pass ?? "live");

  let transcribePath = wavPath;
  let normalizedTmp = false;

  if (didNormalize) {
    const tmpPath = wavPath.replace(/\.wav$/, ".norm.wav");
    await writeFile(tmpPath, transcribeBuffer);
    transcribePath = tmpPath;
    normalizedTmp = true;
  }

  const baseName = transcribePath.replace(/\.wav$/, "");
  const isFinal = options?.pass === "final";
  const outFile = baseName + (isFinal ? ".json" : ".txt");

  const bin = resolveWhisperBin(config);

  const args = buildWhisperArgs(config, {
    modelPath,
    inputPath: transcribePath,
    outputBase: baseName,
    format: isFinal ? "json-full" : "txt",
    pass: options?.pass ?? "live",
    noTimestamps: !isFinal,
    attendees: options?.attendees,
  });

  // P3: lower whisper-cli's QoS so the Swift audio capture (default priority)
  // never starves during live recording. Applies to both live + final passes
  // since they share this spawn site; fail-opens when taskpolicy is unavailable.
  const { command, args: spawnArgs } = applyQoS(bin, args, config);

  const timeout = isFinal ? 300_000 : 120_000;

  return new Promise((resolve, reject) => {
    execFile(command, spawnArgs, { timeout, maxBuffer: 1024 * 1024 }, async (err) => {
      if (normalizedTmp) {
        await unlink(transcribePath).catch(() => {});
      }

      if (err) {
        reject(new Error(`whisper-cli failed for ${wavPath}: ${err.message}`));
        return;
      }

      let raw: string;
      try {
        raw = (await readFile(outFile, "utf-8")).trim();
      } catch (readErr) {
        // whisper-cli exited 0 but its output file is missing/unreadable — a
        // real I/O failure, not silence. Reject so the chunk is tracked as
        // failed (pipeline.ts marks status "failed") instead of being recorded
        // as a successful empty transcription and lost from recovery.
        reject(new Error(`whisper-cli output missing for ${wavPath}: ${readErr instanceof Error ? readErr.message : String(readErr)}`));
        return;
      }
      await unlink(outFile).catch(() => {});
      const phrasebook = getPhrasebook(config);
      const clean = (value: string): string => {
        const text = cleanText(value);
        return text ? phrasebook.apply(text) : "";
      };
      if (!isFinal) {
        resolve({ chunkIndex, source, text: clean(raw), metrics });
        return;
      }

      try {
        const data = JSON.parse(raw);
        if (!Array.isArray(data?.transcription)) throw new Error("missing transcription array");
        const decoded = parseWhisperJson(data);
        const segments = decoded.map(({ words, ...segment }) => {
          const text = clean(segment.text);
          return { ...segment, text, words: text === segment.text ? words : undefined };
        })
          .filter((segment) => segment.text);
        resolve({
          chunkIndex, source, metrics, segments,
          text: segments.map((segment) => segment.text).join(" "),
          decoderEmpty: decoded.length === 0,
        });
      } catch (parseError) {
        reject(new Error(`Invalid whisper-cli JSON for ${wavPath}: ${parseError instanceof Error ? parseError.message : String(parseError)}`));
      }
    });
  });
}

export function parseChunkFilename(filename: string): { source: "mic" | "sys"; index: number } | null {
  const match = filename.match(MIC_OR_SYS_CHUNK_RE);
  if (!match) return null;
  return { source: match[1] as "mic" | "sys", index: parseInt(match[2], 10) };
}
