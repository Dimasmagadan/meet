import { existsSync, readFileSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import chalk from "chalk";
import { createInterface, type Interface as RlInterface } from "node:readline";
import { formatDuration } from "./talk-time.js";
import { expandPath, writeAtomic } from "./storage.js";
import { parseTranscriptEntries } from "./assembler.js";
import { renameSpeaker } from "./speaker-rename.js";
import {
  appendMatchesLog,
  centroidsOf,
  cosineSimilarity,
  loadRegistry,
  matchesLogPath,
  mergeSpeakers,
  saveRegistry,
  type RegistrySpeaker,
  type SpeakerRegistry,
} from "./speaker-registry.js";
import { acquireRegistryLock, releaseRegistryLock } from "./locks.js";
import { shellQuote } from "./speakers-suggest.js";

// Cosine above which two registry voices are surfaced as possible duplicates.
// Aligned with CENTROID_ATTACH_PORCH (0.65): at or above the porch the registry
// itself already treats a near-miss as "same voice through another channel", so
// remaining pairs there are missed attaches or pre-porch registrations. Below
// it the WeSpeaker space has a high similarity floor — thresholding at 0.55
// flagged a dozen unrelated pairs per voice. Tunable per run via
// `meet speakers identify --dup-threshold`.
export const DEFAULT_DUP_THRESHOLD = 0.65;

const SAMPLE_LIMIT = 12;
const TEXT_CLIP = 200;
const MERGE_SUGGESTION_LIMIT = 3;

interface SpeakerRegistryMeta {
  globalSpeakerId: string;
  matchedName: string | null;
  score?: number;
}

interface SpeakersRecord {
  speakerNames?: Record<string, string>;
  speakerRegistry?: Record<string, SpeakerRegistryMeta>;
  talkTime?: { totalSeconds: number; speakers: Array<{ label: string; seconds: number; percent: number }> };
}

export interface SpeakerUtterance {
  time: string;   // wall-clock "HH:MM:SS" from the transcript line
  text: string;
}

export interface SpeakerMeetingData {
  dir: string;             // basename of the meeting dir under the output dir
  date: string;            // "YYYY-MM-DD HH:MM" derived from the dir name
  canonicalId: string;     // canonical "Speaker N" key in speakerRegistry
  displayLabel: string;    // what the transcript body currently shows (speakerNames override)
  talkSeconds: number | null;
  utterances: SpeakerUtterance[];
}

export interface SpeakerData {
  globalId: string;
  meetings: SpeakerMeetingData[];
  totalUtterances: number;
  totalTalkSeconds: number;
  lastMeetingDate: string | null;
}

export interface DupPair {
  a: string;
  b: string;
  score: number;
}

export interface IdentifyScan {
  registry: SpeakerRegistry;
  byGlobalId: Map<string, SpeakerData>;
  dupPairs: DupPair[];
  unseenIds: string[];   // active registry entries no scanned meeting references
}

// The durable per-utterance speaker state after finalize is transcript.md labels +
// speakers.json (session dirs are deleted). This reconstructs, per registry global
// id, every meeting that referenced it and the utterances its label carries — the
// context a human needs to attach a name to a voice.
export function scanMeetingSpeakers(opts: { outputDir: string; registryPath: string; dupThreshold?: number }): IdentifyScan {
  const outputDir = expandPath(opts.outputDir);
  const registry = loadRegistry(opts.registryPath);
  const byGlobalId = new Map<string, SpeakerData>();

  if (existsSync(outputDir)) {
    for (const dirent of readdirSync(outputDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dirPath = join(outputDir, dirent.name);
      const speakersPath = join(dirPath, "speakers.json");
      if (!existsSync(speakersPath)) continue;
      let record: SpeakersRecord;
      try {
        record = JSON.parse(readFileSync(speakersPath, "utf-8")) as SpeakersRecord;
      } catch {
        continue;
      }
      const regMap = record.speakerRegistry;
      if (!regMap) continue;
      const speakerNames = record.speakerNames ?? {};
      const entries = existsSync(join(dirPath, "transcript.md"))
        ? parseTranscriptEntries(readFileSync(join(dirPath, "transcript.md"), "utf-8"))
        : [];

      for (const [canonical, meta] of Object.entries(regMap)) {
        if (!meta?.globalSpeakerId) continue;
        const globalId = meta.globalSpeakerId;
        const displayLabel = speakerNames[canonical] ?? canonical;
        const utterances = entries
          .filter((e) => e.speaker === displayLabel || e.speaker === canonical)
          .map((e) => ({ time: e.timestamp, text: e.text }));
        const talkRow = record.talkTime?.speakers.find((s) => s.label === displayLabel || s.label === canonical);

        let data = byGlobalId.get(globalId);
        if (!data) {
          data = { globalId, meetings: [], totalUtterances: 0, totalTalkSeconds: 0, lastMeetingDate: null };
          byGlobalId.set(globalId, data);
        }
        data.meetings.push({
          dir: dirent.name,
          date: formatMeetingDate(dirent.name),
          canonicalId: canonical,
          displayLabel,
          talkSeconds: talkRow ? talkRow.seconds : null,
          utterances,
        });
        data.totalUtterances += utterances.length;
        if (talkRow) data.totalTalkSeconds += talkRow.seconds;
      }
    }
  }

  for (const data of byGlobalId.values()) {
    data.meetings.sort((a, b) => a.dir.localeCompare(b.dir));
    data.lastMeetingDate = data.meetings[data.meetings.length - 1]?.date ?? null;
  }

  const dupThreshold = opts.dupThreshold ?? DEFAULT_DUP_THRESHOLD;
  const seen = new Set(byGlobalId.keys());
  const unseenIds = registry.speakers
    .filter((s) => !s.quarantined && !s.isSelf && !seen.has(s.id))
    .map((s) => s.id);

  return { registry, byGlobalId, dupPairs: computeDupCandidates(registry, dupThreshold), unseenIds };
}

// Max cosine across both rows' voice variants. Includes named entries — a
// near-identical pair of named rows (two "Алена") is exactly the same mistake.
export function computeDupCandidates(registry: SpeakerRegistry, threshold: number): DupPair[] {
  const active = registry.speakers.filter((s) => !s.quarantined && !s.isSelf);
  const pairs: DupPair[] = [];
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      const a = active[i];
      const b = active[j];
      if (a.backend !== b.backend) continue;
      let best = -Infinity;
      for (const ca of centroidsOf(a)) {
        for (const cb of centroidsOf(b)) {
          const score = cosineSimilarity(ca, cb);
          if (score > best) best = score;
        }
      }
      if (best >= threshold) pairs.push({ a: a.id, b: b.id, score: best });
    }
  }
  return pairs.sort((x, y) => y.score - x.score);
}

function formatMeetingDate(dir: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})/.exec(dir);
  return m ? `${m[1]} ${m[2]}:${m[3]}` : dir;
}

function formatTalk(seconds: number): string {
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    const m = Math.round((seconds - h * 3600) / 60);
    return `${h}h ${String(m).padStart(2, "0")}m`;
  }
  return formatDuration(seconds);
}

function clip(text: string): string {
  return text.length > TEXT_CLIP ? `${text.slice(0, TEXT_CLIP)}…` : text;
}

function entryLabel(entry: RegistrySpeaker): string {
  const flags = entry.quarantined ? " [quarantined]" : entry.isSelf ? " [self]" : "";
  return entry.name ? `"${entry.name}"` : entry.isSelf ? "[self]" : `unnamed${flags}`;
}

// Evenly spread sample when there are more items than fit — "last N" would
// only show the most recent meeting, which is the least informative slice
// for attaching a name to a voice.
function sampleSpread<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  const picked: T[] = [];
  for (let i = 0; i < limit; i++) {
    picked.push(items[Math.round((i * (items.length - 1)) / (limit - 1))]);
  }
  return picked;
}

export function buildIdentifyOverview(scan: IdentifyScan, opts: { dupThreshold?: number; limit?: number } = {}): string[] {
  const dupThreshold = opts.dupThreshold ?? DEFAULT_DUP_THRESHOLD;
  const lines: string[] = [];
  const named = scan.registry.speakers.filter((s) => s.name).length;
  const unnamed = scan.registry.speakers.filter((s) => !s.name && !s.isSelf && !s.quarantined);
  lines.push(`Registry: ${scan.registry.speakers.length} speaker(s) — ${unnamed.length} unnamed, ${named} named`);
  if (unnamed.length === 0) {
    lines.push("All speakers are named.");
    return lines;
  }

  const dupBySpeaker = new Map<string, DupPair>();
  for (const pair of scan.dupPairs) {
    if (!dupBySpeaker.has(pair.a)) dupBySpeaker.set(pair.a, pair);
    if (!dupBySpeaker.has(pair.b)) dupBySpeaker.set(pair.b, pair);
  }

  const rows = unnamed
    .map((s) => ({ entry: s, data: scan.byGlobalId.get(s.id) }))
    .sort((x, y) => (y.data?.totalTalkSeconds ?? 0) - (x.data?.totalTalkSeconds ?? 0)
      || (y.data?.lastMeetingDate ?? "").localeCompare(x.data?.lastMeetingDate ?? ""));

  lines.push(`Unnamed voices by total talk time (dup threshold ${dupThreshold.toFixed(2)}):`);
  lines.push("");
  const limit = opts.limit ?? 25;
  for (const { entry, data } of rows.slice(0, limit)) {
    const dup = dupBySpeaker.get(entry.id);
    const dupSuffix = dup ? `  ↔ ${dup.a === entry.id ? dup.b : dup.a} (${dup.score.toFixed(2)})` : "";
    const heard = data
      ? `${String(data.meetings.length).padStart(3)} meet  ${formatTalk(data.totalTalkSeconds).padStart(8)}  last ${data.lastMeetingDate}  ${String(data.totalUtterances).padStart(4)} lines`
      : "  no meeting references";
    lines.push(`  ${entry.id}  ${heard}${dupSuffix}`);
  }
  if (rows.length > limit) lines.push(`  … and ${rows.length - limit} more (meet speakers identify <id> to inspect)`);

  if (scan.unseenIds.length > 0) {
    const shown = scan.unseenIds.slice(0, 10);
    const more = scan.unseenIds.length - shown.length;
    lines.push("");
    lines.push(`Never seen in scanned meetings: ${shown.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`);
  }
  return lines;
}

export function buildIdentifyCard(
  scan: IdentifyScan,
  globalId: string,
  opts: { dupThreshold?: number; full?: boolean } = {},
): string[] {
  const entry = scan.registry.speakers.find((s) => s.id === globalId);
  if (!entry) throw new Error(`No registry speaker with id ${globalId}`);

  const lines: string[] = [];
  lines.push(`${globalId} — ${entryLabel(entry)}`);
  lines.push(`  backend ${entry.backend} | registered ${entry.createdAt.slice(0, 10)} | matched in ${entry.matchCount} meeting(s) | first seen in session ${entry.sourceMeetingId}`);

  const data = scan.byGlobalId.get(globalId);
  if (!data || data.meetings.length === 0) {
    lines.push("");
    lines.push("No scanned meeting references this voice.");
  } else {
    lines.push("");
    lines.push(`Meetings (${data.meetings.length}) — total talk ${formatTalk(data.totalTalkSeconds)}:`);
    for (const m of data.meetings) {
      const labelSuffix = m.displayLabel !== m.canonicalId ? ` (shows as "${m.displayLabel}")` : "";
      const talk = m.talkSeconds !== null ? formatTalk(m.talkSeconds) : "?";
      lines.push(`  ${m.date}  ${m.dir}  ${m.canonicalId}${labelSuffix}  ${talk}  ${m.utterances.length} line${m.utterances.length === 1 ? "" : "s"}`);
    }

    const flat = data.meetings.flatMap((m) => m.utterances.map((u) => ({ date: m.date, ...u })));
    lines.push("");
    if (flat.length === 0) {
      lines.push("No utterances found under this voice's labels.");
    } else {
      const sample = opts.full ? flat : sampleSpread(flat, SAMPLE_LIMIT);
      if (sample.length < flat.length) lines.push(`Utterances (${sample.length} of ${flat.length} — --full for everything):`);
      else lines.push(`Utterances (${flat.length}):`);
      for (const u of sample) lines.push(`  ${u.date} [${u.time}] ${clip(u.text)}`);
    }
  }

  const dups = scan.dupPairs.filter((p) => p.a === globalId || p.b === globalId);
  if (dups.length > 0) {
    lines.push("");
    lines.push("Possible duplicates:");
    for (const dup of dups) {
      const otherId = dup.a === globalId ? dup.b : dup.a;
      const other = scan.registry.speakers.find((s) => s.id === otherId);
      const otherData = scan.byGlobalId.get(otherId);
      const heard = otherData ? `${otherData.meetings.length} meeting(s)` : "no meeting references";
      lines.push(`  ↔ ${otherId} (${dup.score.toFixed(2)}) — ${other ? entryLabel(other) : "?"}, ${heard}`);
    }
  }

  lines.push("");
  lines.push("Next:");
  if (!entry.name) lines.push(`  meet speakers name ${globalId} "<name>"`);
  const mergeSuggestions = dups.map((dup) => {
    const otherId = dup.a === globalId ? dup.b : dup.a;
    const other = scan.registry.speakers.find((s) => s.id === otherId);
    const [keep, drop] = pickMergeDirection(entry, other);
    return `  meet speakers merge ${keep} ${drop}`;
  });
  for (const line of mergeSuggestions.slice(0, MERGE_SUGGESTION_LIMIT)) lines.push(line);
  if (mergeSuggestions.length > MERGE_SUGGESTION_LIMIT) {
    lines.push(`  … +${mergeSuggestions.length - MERGE_SUGGESTION_LIMIT} more pairs above the dup threshold`);
  }
  lines.push(`  meet speakers forget ${globalId}`);
  return lines;
}

// Prefer keeping the named row (auto-labels keep working), else the one with
// more accumulated matches, else the older print — drop the other.
function pickMergeDirection(a?: RegistrySpeaker, b?: RegistrySpeaker): [string, string] {
  if (!a || !b) return ["<keep>", "<drop>"];
  let keep = a;
  let drop = b;
  if (!keep.name && b.name) [keep, drop] = [b, a];
  else if (b.matchCount > keep.matchCount || (b.matchCount === keep.matchCount && b.createdAt < keep.createdAt)) [keep, drop] = [b, a];
  return [keep.id, drop.id];
}

export interface IdentifyPaths {
  outputDir: string;    // ~/Meetings by default (config.outputDir)
  registryPath: string; // config.speakerRegistryPath
}

export interface NameBackfillResult {
  meetingsTried: number;
  patched: number;
  failures: Array<{ dir: string; error: string }>;
}

export interface NameSpeakerResult {
  backfill: NameBackfillResult | null;
}

// Names a registry voice and, by default, backfills every past meeting that
// references it via the ordinary rename path (transcript*.md bodies + footers,
// index.md, speakerNames) so one name lands everywhere at once. The registry
// write happens first: even if some meetings fail, future meetings already
// auto-apply the name. Serialized by the global registry lock (re-entered by
// each renameSpeaker call).
export async function nameRegistrySpeaker(
  paths: IdentifyPaths,
  globalId: string,
  newName: string,
  opts: { backfill: boolean },
): Promise<NameSpeakerResult> {
  const locked = acquireRegistryLock(`name ${globalId}`);
  if (!locked) throw new Error("registry busy: another speaker-registry write is running, retry in a moment");
  try {
    const registry = loadRegistry(paths.registryPath);
    const entry = registry.speakers.find((s) => s.id === globalId);
    if (!entry) throw new Error(`No registry speaker with id ${globalId}`);
    if (entry.isSelf) throw new Error("Self voiceprints never carry a display name");
    if (entry.quarantined) throw new Error(`Speaker ${globalId} is quarantined — use \`meet speakers forget ${globalId}\` instead`);

    entry.name = newName;
    await saveRegistry(registry, paths.registryPath);
    await appendMatchesLog(matchesLogPath(paths.registryPath), [
      `${new Date().toISOString()} - ${globalId} named "${newName}"`,
    ]);

    let backfill: NameBackfillResult | null = null;
    if (opts.backfill) {
      backfill = { meetingsTried: 0, patched: 0, failures: [] };
      const scan = scanMeetingSpeakers({ outputDir: paths.outputDir, registryPath: paths.registryPath });
      const data = scan.byGlobalId.get(globalId);
      if (data) {
        for (const meeting of data.meetings) {
          backfill.meetingsTried++;
          try {
            await renameSpeaker(join(paths.outputDir, meeting.dir), meeting.canonicalId, newName, {
              speakerRegistryEnabled: true,
              registryPath: paths.registryPath,
            });
            backfill.patched++;
          } catch (err) {
            // Fail open per meeting: the registry name is already saved, and a
            // single broken meeting dir must not block naming the voice.
            backfill.failures.push({ dir: meeting.dir, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
    }
    return { backfill };
  } finally {
    releaseRegistryLock();
  }
}

// After the registry merge, every meeting's speakerRegistry map still points
// the merged-away id — `meet rename` propagation and the identify scan both
// read those maps, so rewrite them to the surviving id (matchedName/score are
// historical match-time values and stay untouched).
export async function rewriteSpeakerRegistryRefs(outputDir: string, dropId: string, keepId: string): Promise<number> {
  if (!existsSync(outputDir)) return 0;
  let rewritten = 0;
  for (const dirent of readdirSync(outputDir, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const speakersPath = join(outputDir, dirent.name, "speakers.json");
    if (!existsSync(speakersPath)) continue;
    let raw: string;
    try {
      raw = await readFile(speakersPath, "utf-8");
    } catch {
      continue;
    }
    let record: SpeakersRecord;
    try {
      record = JSON.parse(raw) as SpeakersRecord;
    } catch {
      continue;
    }
    if (!record.speakerRegistry) continue;
    let changed = false;
    const speakerRegistry: Record<string, SpeakerRegistryMeta> = {};
    for (const [canonical, meta] of Object.entries(record.speakerRegistry)) {
      if (meta?.globalSpeakerId === dropId) {
        speakerRegistry[canonical] = { ...meta, globalSpeakerId: keepId };
        changed = true;
      } else if (meta) {
        speakerRegistry[canonical] = meta;
      }
    }
    if (!changed) continue;
    try {
      await writeAtomic(speakersPath, JSON.stringify({ ...record, speakerRegistry }, null, 2));
      rewritten++;
    } catch {
      continue;
    }
  }
  return rewritten;
}

export interface MergeSpeakersResult {
  kept: RegistrySpeaker;
  meetingsRewritten: number;
}

export async function mergeRegistrySpeakers(paths: IdentifyPaths, keepId: string, dropId: string): Promise<MergeSpeakersResult> {
  const locked = acquireRegistryLock(`merge ${dropId} into ${keepId}`);
  if (!locked) throw new Error("registry busy: another speaker-registry write is running, retry in a moment");
  try {
    const registry = loadRegistry(paths.registryPath);
    const keepEntry = registry.speakers.find((s) => s.id === keepId);
    const dropEntry = registry.speakers.find((s) => s.id === dropId);
    let score = 0;
    if (keepEntry && dropEntry) {
      for (const ca of centroidsOf(keepEntry)) {
        for (const cb of centroidsOf(dropEntry)) {
          const s = cosineSimilarity(ca, cb);
          if (s > score) score = s;
        }
      }
    }
    const kept = mergeSpeakers(registry, keepId, dropId);
    await saveRegistry(registry, paths.registryPath);
    const meetingsRewritten = await rewriteSpeakerRegistryRefs(expandPath(paths.outputDir), dropId, keepId);
    await appendMatchesLog(matchesLogPath(paths.registryPath), [
      `${new Date().toISOString()} - ${dropId} merged into ${keepId} @ ${score.toFixed(4)}`,
    ]);
    return { kept, meetingsRewritten };
  } finally {
    releaseRegistryLock();
  }
}

export function runSpeakersIdentify(
  paths: IdentifyPaths,
  globalId: string | undefined,
  opts: { dupThreshold?: number; full?: boolean } = {},
): string[] {
  const scan = scanMeetingSpeakers({ outputDir: paths.outputDir, registryPath: paths.registryPath, dupThreshold: opts.dupThreshold });
  if (globalId) {
    return buildIdentifyCard(scan, globalId, { dupThreshold: opts.dupThreshold, full: opts.full });
  }
  return buildIdentifyOverview(scan, { dupThreshold: opts.dupThreshold });
}

const REVIEW_MEETING_BATCH = 3;
const REVIEW_UTTERANCES_PER_MEETING = 4;

// Ctrl-D/Ctrl-C mid-question resolves the promise with this sentinel — the
// loop treats it as quit instead of hanging or misparsing an empty line.
const ANSWER_CLOSED = "\x04";

export interface ReviewReadline {
  question: (query: string, callback: (answer: string) => void) => void;
  close: () => void;
  once: RlInterface["once"];
  off: RlInterface["off"];
}

export interface ReviewDeps {
  createInterface?: (options: { input: NodeJS.ReadableStream; output?: NodeJS.WritableStream | null }) => ReviewReadline;
  print?: (line: string) => void;
}

export interface ReviewNamed {
  globalId: string;
  name: string;
  patched: number;
  meetingsTried: number;
}

export interface ReviewOutcome {
  named: ReviewNamed[];
  skipped: number;
  remaining: number;
}

type ReviewStep =
  | { action: "quit" }
  | { action: "skip" }
  | { action: "named"; named: ReviewNamed };

function ask(rl: ReviewReadline, query: string): Promise<string> {
  return new Promise((resolve) => {
    const onClose = () => resolve(ANSWER_CLOSED);
    rl.once("close", onClose);
    rl.question(query, (answer) => {
      rl.off("close", onClose);
      resolve(answer ?? "");
    });
  });
}

// Pasted names often come wrapped in quotes (from the copy-paste lines above).
function stripName(raw: string): string {
  return raw.replace(/^["'`]+|["'`]+$/g, "").trim();
}

// Interactive naming loop over unnamed registry voices. Each voice prints its
// newest meetings (newest first, absolute dir paths) with a few utterances
// each, then asks for a name: Enter skips, `m` widens the view (next 3
// meetings, then more utterances per already-shown meeting), `q` quits,
// anything else becomes the name — written to the registry first, then
// backfilled across every past meeting via the ordinary rename path.
export async function runSpeakersReview(paths: IdentifyPaths, startId: string | undefined, deps: ReviewDeps = {}): Promise<ReviewOutcome> {
  const print = deps.print ?? ((line: string) => console.log(line));
  const scan = scanMeetingSpeakers({ outputDir: paths.outputDir, registryPath: paths.registryPath });

  const queue = scan.registry.speakers
    .filter((s) => !s.name && !s.isSelf && !s.quarantined && scan.byGlobalId.has(s.id))
    .map((s) => ({ entry: s, data: scan.byGlobalId.get(s.id)! }))
    .sort((x, y) => y.data.totalTalkSeconds - x.data.totalTalkSeconds
      || (y.data.lastMeetingDate ?? "").localeCompare(x.data.lastMeetingDate ?? ""));

  const outcome: ReviewOutcome = { named: [], skipped: 0, remaining: 0 };
  let items = queue;
  if (startId) {
    const item = queue.find((q) => q.entry.id === startId);
    if (!item) {
      if (scan.registry.speakers.some((s) => s.id === startId)) {
        print(`No scanned meeting references ${startId} — nothing to show.`);
        return outcome;
      }
      throw new Error(`No registry speaker with id ${startId}`);
    }
    items = [item];
  } else if (queue.length === 0) {
    print(scan.unseenIds.length > 0
      ? `All voices heard in meetings are named. (${scan.unseenIds.length} registry voices have no meeting references.)`
      : "All speakers are named.");
    return outcome;
  } else {
    print(`Reviewing ${queue.length} unnamed voice(s) by total talk time — q quits anytime.`);
  }

  const createInterface = deps.createInterface ?? createInterfaceDefault;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const item of items) {
      const step = await reviewOne(paths, scan, item.entry, item.data, rl, print);
      if (step.action === "quit") break;
      if (step.action === "skip") outcome.skipped++;
      if (step.action === "named") outcome.named.push(step.named);
    }
  } finally {
    rl.close();
  }
  outcome.remaining = Math.max(0, queue.length - outcome.named.length - outcome.skipped);
  return outcome;
}

function createInterfaceDefault(options: { input: NodeJS.ReadableStream; output?: NodeJS.WritableStream | null }): ReviewReadline {
  return createInterface({ input: options.input, output: options.output ?? undefined });
}

async function reviewOne(
  paths: IdentifyPaths,
  scan: IdentifyScan,
  entry: RegistrySpeaker,
  data: SpeakerData,
  rl: ReviewReadline,
  print: (line: string) => void,
): Promise<ReviewStep> {
  const outputDir = expandPath(paths.outputDir);
  const dup = scan.dupPairs.find((p) => p.a === entry.id || p.b === entry.id);
  const dupHint = dup ? `  ↔ ${dup.a === entry.id ? dup.b : dup.a} (${dup.score.toFixed(2)})` : "";
  print("");
  print(`${entry.id} — ${data.meetings.length} meeting(s) total, talk ${formatTalk(data.totalTalkSeconds)}, ${data.totalUtterances} lines${dupHint}`);

  // Newest first, but meetings with no utterances under this voice's label go
  // to the tail of the paging order — three "(no transcript lines)" screens
  // identify nobody. Still reachable through `m`.
  const byRecencyDesc = (a: SpeakerMeetingData, b: SpeakerMeetingData) => b.dir.localeCompare(a.dir);
  const newestFirst = [
    ...data.meetings.filter((m) => m.utterances.length > 0).sort(byRecencyDesc),
    ...data.meetings.filter((m) => m.utterances.length === 0).sort(byRecencyDesc),
  ];
  let meetingsShown = 0;
  let perMeeting = REVIEW_UTTERANCES_PER_MEETING;

  for (;;) {
    print("");
    const batch = newestFirst.slice(meetingsShown, meetingsShown + REVIEW_MEETING_BATCH);
    for (const m of batch) {
      print(`  ${m.date}  ${join(outputDir, m.dir)}`);
      if (m.utterances.length === 0) {
        print(`    (no transcript lines under this label)`);
      }
      for (const u of m.utterances.slice(0, perMeeting)) print(`    [${u.time}] ${clip(u.text)}`);
      if (m.utterances.length > perMeeting) print(`    … +${m.utterances.length - perMeeting} more in this meeting (m = more)`);
    }
    meetingsShown += batch.length;
    if (meetingsShown >= newestFirst.length) {
      print(`(all ${newestFirst.length} meeting(s) shown — m restarts the pages with more utterances each)`);
    }

    const answer = (await ask(rl, "Name (Enter = skip, m = more, q = quit): ")).trim();
    if (answer === ANSWER_CLOSED || answer.toLowerCase() === "q") return { action: "quit" };
    if (answer.toLowerCase() === "m") {
      // Pages restart from the newest meeting once every meeting has been
      // shown, but each page now carries twice as many utterances — "more"
      // first widens the meeting set, then deepens it.
      if (meetingsShown >= newestFirst.length) {
        perMeeting *= 2;
        meetingsShown = 0;
      }
      continue;
    }
    const name = stripName(answer);
    if (!name) return { action: "skip" };

    const result = await nameRegistrySpeaker(paths, entry.id, name, { backfill: true });
    const b = result.backfill;
    print(chalk.green(`Named ${entry.id} → "${name}"${b && b.meetingsTried > 0 ? `, backfilled ${b.patched}/${b.meetingsTried} meeting(s)` : ""}.`));
    if (b) {
      for (const f of b.failures) print(chalk.yellow(`  ${f.dir}: ${f.error}`));
    }
    return { action: "named", named: { globalId: entry.id, name, patched: b?.patched ?? 0, meetingsTried: b?.meetingsTried ?? 0 } };
  }
}
