import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import {
  mergeSpeakers,
  saveRegistry,
  MAX_CENTROIDS,
  type RegistrySpeaker,
  type SpeakerRegistry,
} from "./speaker-registry.js";
import {
  scanMeetingSpeakers,
  computeDupCandidates,
  buildIdentifyOverview,
  buildIdentifyCard,
  nameRegistrySpeaker,
  mergeRegistrySpeakers,
  rewriteSpeakerRegistryRefs,
  runSpeakersReview,
  DEFAULT_DUP_THRESHOLD,
  type IdentifyScan,
  type ReviewDeps,
} from "./speakers-identify.js";
import { setSessionsDirForTest, releaseAllRegistryLocks } from "./locks.js";

function makeTmpDir(): string {
  const dir = join(tmpdir(), `meet-test-identify-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Two non-collinear unit-ish 256-d vectors with a known cosine.
function vec(seed: number, dim = 256): number[] {
  const v: number[] = [];
  for (let i = 0; i < dim; i++) v.push(((seed * 31 + i * 7) % 101) / 100);
  return v;
}

function normalize(v: number[]): number[] {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

// A unit basis vector — truly orthogonal to the vec() family (their pairwise
// cosines are shift-correlations, far too high for a 0.55 dup threshold).
function unit(index: number, dim = 256): number[] {
  const v = Array<number>(dim).fill(0);
  v[index] = 1;
  return v;
}

function entry(id: string, emb: number[], extra: Partial<RegistrySpeaker> = {}): RegistrySpeaker {
  return {
    id,
    name: null,
    embedding: emb,
    backend: "diarizer-manager",
    createdAt: "2026-08-01T00:00:00.000Z",
    sourceMeetingId: "m0",
    matchCount: 0,
    ...extra,
  };
}

interface MeetingSpec {
  dir: string;
  registry?: Record<string, { globalSpeakerId: string; matchedName: string | null; score?: number }>;
  speakerNames?: Record<string, string>;
  segments?: Array<{ speaker: string }>;
  talkTime?: { totalSeconds: number; speakers: Array<{ label: string; seconds: number; percent: number }> };
  transcriptLines?: string[];
}

function writeMeeting(root: string, spec: MeetingSpec): void {
  const dir = join(root, spec.dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "speakers.json"), JSON.stringify(
    {
      version: 1,
      sessionId: spec.dir,
      diarization: { ok: true, speakerCount: 2 },
      segments: spec.segments ?? [],
      entryAssignments: [],
      ...(spec.registry ? { speakerRegistry: spec.registry } : {}),
      ...(spec.speakerNames ? { speakerNames: spec.speakerNames } : {}),
      ...(spec.talkTime ? { talkTime: spec.talkTime } : {}),
    },
    null,
    2,
  ));
  if (spec.transcriptLines) {
    writeFileSync(join(dir, "transcript.md"), `# Meeting — 01.08.2026 10:00\n\n${spec.transcriptLines.join("\n")}\n`);
  }
}

let root: string;
let regPath: string;
let lockDir: string;

beforeEach(() => {
  root = makeTmpDir();
  regPath = join(root, "registry.json");
  lockDir = makeTmpDir();
  setSessionsDirForTest(lockDir);
});

afterEach(() => {
  releaseAllRegistryLocks();
  setSessionsDirForTest(null);
  rmSync(root, { recursive: true, force: true });
  rmSync(lockDir, { recursive: true, force: true });
});

describe("scanMeetingSpeakers", () => {
  it("collects utterances and talk time per global id across meetings", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    const B = entry("voice-b", normalize(vec(50)));
    await saveRegistry({ version: 1, speakers: [A, B] }, regPath);

    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: {
        "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null, score: 0.8 },
        "Speaker 2": { globalSpeakerId: "voice-b", matchedName: null, score: 0.9 },
      },
      talkTime: { totalSeconds: 100, speakers: [{ label: "Speaker 1", seconds: 60, percent: 60 }, { label: "Speaker 2", seconds: 40, percent: 40 }] },
      transcriptLines: [
        "**[10:00:10] Speaker 1:** привет",
        "**[10:00:40] Speaker 2:** здарова",
        "**[10:01:10] Me:** ок",
        "**[10:01:40] Others:** хм",
      ],
    });
    writeMeeting(root, {
      dir: "2026-08-05_11-30-beta",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null, score: 0.7 } },
      speakerNames: { "Speaker 1": "Гость" },
      talkTime: { totalSeconds: 30, speakers: [{ label: "Гость", seconds: 30, percent: 100 }] },
      transcriptLines: [
        "**[11:31:00] Гость:** повторная встреча",
        "**[11:31:30] Speaker 1:** старая метка тоже ловится",
      ],
    });

    const scan = scanMeetingSpeakers({ outputDir: root, registryPath: regPath });
    const data = scan.byGlobalId.get("voice-a");
    assert.ok(data);
    assert.equal(data.meetings.length, 2);
    assert.equal(data.totalUtterances, 3);
    assert.equal(data.totalTalkSeconds, 90);
    assert.equal(data.lastMeetingDate, "2026-08-05 11:30");
    assert.deepEqual(
      data.meetings[0].utterances.map((u) => u.text),
      ["привет"],
    );
    // Both the speakerNames display label and the stale canonical label match.
    assert.deepEqual(
      data.meetings[1].utterances.map((u) => u.text),
      ["повторная встреча", "старая метка тоже ловится"],
    );
    // Me/Others/other voices never leak into the voice's utterances.
    assert.ok(!data.meetings[0].utterances.some((u) => u.text === "здарова"));
    assert.ok(!data.meetings[0].utterances.some((u) => u.text === "ок"));
  });

  it("reports registry entries no scanned meeting references as unseen", async () => {
    const A = entry("seen", normalize(vec(1)));
    const Z = entry("unseen", normalize(vec(2)));
    await saveRegistry({ version: 1, speakers: [A, Z] }, regPath);
    writeMeeting(root, { dir: "2026-08-01_10-00-alpha", registry: { "Speaker 1": { globalSpeakerId: "seen", matchedName: null } } });

    const scan = scanMeetingSpeakers({ outputDir: root, registryPath: regPath });
    assert.deepEqual(scan.unseenIds, ["unseen"]);
  });

  it("handles a missing output dir without throwing", () => {
    const scan = scanMeetingSpeakers({ outputDir: join(root, "nope"), registryPath: regPath });
    assert.equal(scan.byGlobalId.size, 0);
    assert.deepEqual(scan.dupPairs, []);
  });
});

describe("computeDupCandidates", () => {
  it("flags near-identical voices including named pairs, per the threshold", () => {
    const near = normalize(vec(1).map((x) => x + 0.01));
    const reg: SpeakerRegistry = {
      version: 1,
      speakers: [
        entry("a", normalize(vec(1))),
        entry("b", near, { name: "Алена" }),
        entry("far", unit(5)),
      ],
    };
    const pairs = computeDupCandidates(reg, DEFAULT_DUP_THRESHOLD);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].a, "a");
    assert.equal(pairs[0].b, "b");
    assert.ok(pairs[0].score > 0.99);

    assert.deepEqual(computeDupCandidates(reg, 0.99999), []);
  });

  it("skips cross-backend, quarantined and self entries", () => {
    const v = normalize(vec(1));
    const reg: SpeakerRegistry = {
      version: 1,
      speakers: [
        entry("a", v),
        entry("b", v, { backend: "vbx-offline" }),
        entry("q", v, { quarantined: true }),
        entry("self", v, { isSelf: true }),
      ],
    };
    assert.deepEqual(computeDupCandidates(reg, 0.5), []);
  });
});

describe("buildIdentifyOverview", () => {
  function build(scan: IdentifyScan): string {
    return buildIdentifyOverview(scan).join("\n");
  }

  it("sorts unnamed voices by total talk time and hides named ones", async () => {
    const loud = entry("loud", normalize(vec(1)));
    const quiet = entry("quiet", normalize(vec(2)));
    const named = entry("yana-voice", normalize(vec(3)), { name: "Яна" });
    await saveRegistry({ version: 1, speakers: [loud, quiet, named] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: {
        "Speaker 1": { globalSpeakerId: "loud", matchedName: null },
        "Speaker 2": { globalSpeakerId: "quiet", matchedName: null },
        "Speaker 3": { globalSpeakerId: "yana-voice", matchedName: "Яна" },
      },
      talkTime: { totalSeconds: 120, speakers: [{ label: "Speaker 1", seconds: 100, percent: 1 }, { label: "Speaker 2", seconds: 20, percent: 1 }, { label: "Speaker 3", seconds: 500, percent: 1 }] },
    });

    const text = build(scanMeetingSpeakers({ outputDir: root, registryPath: regPath }));
    const loudIdx = text.indexOf("loud");
    const quietIdx = text.indexOf("quiet");
    assert.ok(loudIdx !== -1 && quietIdx !== -1);
    assert.ok(loudIdx < quietIdx, "louder voice must sort first");
    assert.ok(!text.includes("yana-voice"), "named speakers must not appear in the unnamed overview");
    assert.ok(text.includes("Registry: 3 speaker(s) — 2 unnamed, 1 named"));
  });

  it("lists unseen entries in a tail note", async () => {
    const A = entry("seen", normalize(vec(1)));
    const Z = entry("unseen", normalize(vec(2)));
    await saveRegistry({ version: 1, speakers: [A, Z] }, regPath);
    writeMeeting(root, { dir: "2026-08-01_10-00-alpha", registry: { "Speaker 1": { globalSpeakerId: "seen", matchedName: null } } });

    const text = build(scanMeetingSpeakers({ outputDir: root, registryPath: regPath }));
    assert.ok(text.includes("Never seen in scanned meetings: unseen"));
  });

  it("annotates duplicate pairs inline", async () => {
    const near = normalize(vec(1).map((x) => x + 0.01));
    const A = entry("a", normalize(vec(1)));
    const B = entry("b", near);
    await saveRegistry({ version: 1, speakers: [A, B] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "a", matchedName: null }, "Speaker 2": { globalSpeakerId: "b", matchedName: null } },
    });

    const text = build(scanMeetingSpeakers({ outputDir: root, registryPath: regPath }));
    assert.ok(text.includes("↔ b ("));
  });
});

describe("buildIdentifyCard", () => {
  it("shows meetings, utterances, duplicates and next actions", async () => {
    const near = normalize(vec(1).map((x) => x + 0.01));
    const A = entry("voice-a", normalize(vec(1)), { matchCount: 2 });
    const B = entry("voice-b", near);
    await saveRegistry({ version: 1, speakers: [A, B] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      talkTime: { totalSeconds: 60, speakers: [{ label: "Speaker 1", seconds: 60, percent: 100 }] },
      transcriptLines: ["**[10:00:10] Speaker 1:** первая реплика"],
    });
    writeMeeting(root, {
      dir: "2026-08-05_11-30-beta",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      speakerNames: { "Speaker 1": "Гость" },
      transcriptLines: ["**[11:31:00] Гость:** вторая реплика"],
    });

    const scan = scanMeetingSpeakers({ outputDir: root, registryPath: regPath });
    const text = buildIdentifyCard(scan, "voice-a").join("\n");
    assert.ok(text.includes("voice-a — unnamed"));
    assert.ok(text.includes("Meetings (2)"));
    assert.ok(text.includes("первая реплика"));
    assert.ok(text.includes("вторая реплика"));
    assert.ok(text.includes("↔ voice-b ("));
    assert.ok(text.includes('meet speakers name voice-a "<name>"'));
    assert.ok(text.includes("meet speakers forget voice-a"));
  });

  it("throws on an unknown id", async () => {
    await saveRegistry({ version: 1, speakers: [entry("a", normalize(vec(1)))] }, regPath);
    const scan = scanMeetingSpeakers({ outputDir: root, registryPath: regPath });
    assert.throws(() => buildIdentifyCard(scan, "missing"));
  });
});

describe("mergeSpeakers", () => {
  const reg = (speakers: RegistrySpeaker[]): SpeakerRegistry => ({ version: 1, speakers });

  it("unions centroids up to the cap and sums match counts", () => {
    const keep = entry("keep", normalize(vec(1)), { matchCount: 5, centroids: [normalize(vec(1)), normalize(vec(1).map((x) => x + 0.01))] });
    const drop = entry("drop", normalize(vec(2)), { matchCount: 3, centroids: [normalize(vec(2)), normalize(vec(3)), normalize(vec(4))] });
    const registry = reg([keep, drop]);

    const kept = mergeSpeakers(registry, "keep", "drop");
    assert.equal(registry.speakers.length, 1);
    assert.equal(kept.id, "keep");
    assert.equal(kept.matchCount, 8);
    assert.equal(kept.centroids!.length, MAX_CENTROIDS);
    assert.equal(kept.embedding, kept.centroids![0]);
    // keep's own centroids come first.
    assert.deepEqual(kept.centroids![0], normalize(vec(1)));
  });

  it("prefers the named row and the earliest creation metadata", () => {
    const keep = entry("keep", normalize(vec(1)), { createdAt: "2026-09-01T00:00:00.000Z" });
    const drop = entry("drop", normalize(vec(2)), { name: "Аня", createdAt: "2026-08-01T00:00:00.000Z", sourceMeetingId: "first" });
    const kept = mergeSpeakers(reg([keep, drop]), "keep", "drop");
    assert.equal(kept.name, "Аня");
    assert.equal(kept.createdAt, "2026-08-01T00:00:00.000Z");
    assert.equal(kept.sourceMeetingId, "first");
  });

  it("rejects self-merge, missing ids, cross-backend, quarantined and self entries", () => {
    const v = normalize(vec(1));
    const registry = reg([
      entry("a", v),
      entry("b", v, { backend: "vbx-offline" }),
      entry("q", v, { quarantined: true }),
      entry("self", v, { isSelf: true }),
    ]);
    assert.throws(() => mergeSpeakers(registry, "a", "a"));
    assert.throws(() => mergeSpeakers(registry, "a", "missing"));
    assert.throws(() => mergeSpeakers(registry, "a", "b"), /backends differ/i);
    assert.throws(() => mergeSpeakers(registry, "a", "q"), /quarantined/i);
    assert.throws(() => mergeSpeakers(registry, "a", "self"), /self/i);
  });
});

describe("rewriteSpeakerRegistryRefs", () => {
  it("re-points every meeting reference and preserves match metadata", async () => {
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "drop", matchedName: null, score: 0.58 }, "Speaker 2": { globalSpeakerId: "keep", matchedName: null } },
    });
    writeMeeting(root, { dir: "2026-08-05_11-30-beta", registry: { "Speaker 1": { globalSpeakerId: "drop", matchedName: "Аня" } } });

    const rewritten = await rewriteSpeakerRegistryRefs(root, "drop", "keep");
    assert.equal(rewritten, 2);
    const alpha = JSON.parse(readFileSync(join(root, "2026-08-01_10-00-alpha", "speakers.json"), "utf-8"));
    assert.equal(alpha.speakerRegistry["Speaker 1"].globalSpeakerId, "keep");
    assert.equal(alpha.speakerRegistry["Speaker 1"].score, 0.58);
    assert.equal(alpha.speakerRegistry["Speaker 2"].globalSpeakerId, "keep");
    const beta = JSON.parse(readFileSync(join(root, "2026-08-05_11-30-beta", "speakers.json"), "utf-8"));
    assert.equal(beta.speakerRegistry["Speaker 1"].globalSpeakerId, "keep");
    assert.equal(beta.speakerRegistry["Speaker 1"].matchedName, "Аня");
  });

  it("leaves meetings without the dropped id untouched", async () => {
    writeMeeting(root, { dir: "2026-08-01_10-00-alpha", registry: { "Speaker 1": { globalSpeakerId: "other", matchedName: null } } });
    assert.equal(await rewriteSpeakerRegistryRefs(root, "drop", "keep"), 0);
  });
});

describe("nameRegistrySpeaker", () => {
  it("writes the registry name and backfills every past meeting", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    await saveRegistry({ version: 1, speakers: [A] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      talkTime: { totalSeconds: 60, speakers: [{ label: "Speaker 1", seconds: 60, percent: 100 }] },
      transcriptLines: ["**[10:00:10] Speaker 1:** привет"],
    });

    const result = await nameRegistrySpeaker({ outputDir: root, registryPath: regPath }, "voice-a", "Иван", { backfill: true });
    const registry = JSON.parse(readFileSync(regPath, "utf-8"));
    assert.equal(registry.speakers[0].name, "Иван");

    assert.equal(result.backfill!.patched, 1);
    const transcript = readFileSync(join(root, "2026-08-01_10-00-alpha", "transcript.md"), "utf-8");
    assert.ok(transcript.includes("**[10:00:10] Иван:** привет"));
    const record = JSON.parse(readFileSync(join(root, "2026-08-01_10-00-alpha", "speakers.json"), "utf-8"));
    assert.equal(record.speakerNames["Speaker 1"], "Иван");
  });

  it("keeps transcripts untouched with backfill disabled", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    await saveRegistry({ version: 1, speakers: [A] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      transcriptLines: ["**[10:00:10] Speaker 1:** привет"],
    });

    const result = await nameRegistrySpeaker({ outputDir: root, registryPath: regPath }, "voice-a", "Иван", { backfill: false });
    assert.equal(result.backfill, null);
    const transcript = readFileSync(join(root, "2026-08-01_10-00-alpha", "transcript.md"), "utf-8");
    assert.ok(transcript.includes("Speaker 1"));
  });

  it("fails open per meeting and still saves the registry name", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    await saveRegistry({ version: 1, speakers: [A] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      // No diarization at all — renameSpeaker rejects this meeting.
      segments: [],
    });
    writeFileSync(join(root, "2026-08-01_10-00-alpha", "speakers.json"), JSON.stringify({
      version: 1,
      sessionId: "2026-08-01_10-00-alpha",
      diarization: { ok: false },
      speakerRegistry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
    }));

    const result = await nameRegistrySpeaker({ outputDir: root, registryPath: regPath }, "voice-a", "Иван", { backfill: true });
    assert.equal(result.backfill!.patched, 0);
    assert.equal(result.backfill!.failures.length, 1);
    const registry = JSON.parse(readFileSync(regPath, "utf-8"));
    assert.equal(registry.speakers[0].name, "Иван");
  });

  it("rejects unknown, self and quarantined ids", async () => {
    await saveRegistry({
      version: 1,
      speakers: [entry("self", normalize(vec(1)), { isSelf: true }), entry("q", normalize(vec(2)), { quarantined: true })],
    }, regPath);
    const paths = { outputDir: root, registryPath: regPath };
    await assert.rejects(() => nameRegistrySpeaker(paths, "missing", "Иван", { backfill: true }), /No registry speaker/);
    await assert.rejects(() => nameRegistrySpeaker(paths, "self", "Иван", { backfill: true }), /display name/);
    await assert.rejects(() => nameRegistrySpeaker(paths, "q", "Иван", { backfill: true }), /quarantined/);
  });
});

describe("mergeRegistrySpeakers", () => {
  it("merges registry rows and re-points meetings to the survivor", async () => {
    const near = normalize(vec(1).map((x) => x + 0.01));
    const A = entry("keep", normalize(vec(1)), { matchCount: 5 });
    const B = entry("drop", near, { matchCount: 2 });
    await saveRegistry({ version: 1, speakers: [A, B] }, regPath);
    writeMeeting(root, { dir: "2026-08-01_10-00-alpha", registry: { "Speaker 1": { globalSpeakerId: "drop", matchedName: null } } });

    const { kept, meetingsRewritten } = await mergeRegistrySpeakers({ outputDir: root, registryPath: regPath }, "keep", "drop");
    assert.equal(kept.id, "keep");
    assert.equal(kept.matchCount, 7);
    assert.equal(meetingsRewritten, 1);

    const registry = JSON.parse(readFileSync(regPath, "utf-8"));
    assert.equal(registry.speakers.length, 1);
    assert.equal(registry.speakers[0].id, "keep");

    const record = JSON.parse(readFileSync(join(root, "2026-08-01_10-00-alpha", "speakers.json"), "utf-8"));
    assert.equal(record.speakerRegistry["Speaker 1"].globalSpeakerId, "keep");
  });

  it("keeps rename propagation working after a merge", async () => {
    const near = normalize(vec(1).map((x) => x + 0.01));
    await saveRegistry({
      version: 1,
      speakers: [entry("keep", normalize(vec(1))), entry("drop", near)],
    }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "drop", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      transcriptLines: ["**[10:00:10] Speaker 1:** привет"],
    });

    await mergeRegistrySpeakers({ outputDir: root, registryPath: regPath }, "keep", "drop");
    await nameRegistrySpeaker({ outputDir: root, registryPath: regPath }, "keep", "Иван", { backfill: true });

    const transcript = readFileSync(join(root, "2026-08-01_10-00-alpha", "transcript.md"), "utf-8");
    assert.ok(transcript.includes("**[10:00:10] Иван:** привет"));
    assert.ok(existsSync(join(root, "2026-08-01_10-00-alpha", "speakers.json")));
  });
});

// Stub readline that feeds preset answers and echoes the query like the real
// readline echoes it to stdout; exhausted answers act as Ctrl-D.
function fakeReadline(answers: string[], print: (line: string) => void): ReviewDeps {
  const rl = new EventEmitter() as EventEmitter & {
    question: (q: string, cb: (a: string) => void) => void;
    close: () => void;
  };
  rl.question = (q: string, cb: (a: string) => void) => {
    print(q);
    const next = answers.length > 0 ? answers.shift()! : "\x04";
    process.nextTick(() => cb(next));
  };
  rl.close = () => {};
  return { createInterface: (() => rl) as unknown as ReviewDeps["createInterface"], print };
}

describe("runSpeakersReview", () => {
  it("walks unnamed voices newest-talk-first, names with backfill, skips on Enter", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    const B = entry("voice-b", normalize(vec(2)));
    const named = entry("named", normalize(vec(3)), { name: "Яна" });
    await saveRegistry({ version: 1, speakers: [A, B, named] }, regPath);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      talkTime: { totalSeconds: 100, speakers: [{ label: "Speaker 1", seconds: 100, percent: 100 }] },
      transcriptLines: [
        "**[10:00:10] Speaker 1:** раз",
        "**[10:00:40] Speaker 1:** два",
        "**[10:01:10] Speaker 1:** три",
        "**[10:01:40] Speaker 1:** четыре",
        "**[10:02:10] Speaker 1:** пять",
      ],
    });
    writeMeeting(root, {
      dir: "2026-08-02_11-00-beta",
      registry: { "Speaker 1": { globalSpeakerId: "voice-b", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      talkTime: { totalSeconds: 5, speakers: [{ label: "Speaker 1", seconds: 5, percent: 100 }] },
      transcriptLines: ["**[11:00:10] Speaker 1:** привет"],
    });

    const printed: string[] = [];
    const outcome = await runSpeakersReview(
      { outputDir: root, registryPath: regPath },
      undefined,
      { ...fakeReadline(['"Иван"', ""], (l) => printed.push(l)) },
    );

    assert.deepEqual(outcome, { named: [{ globalId: "voice-a", name: "Иван", patched: 1, meetingsTried: 1 }], skipped: 1, remaining: 0 });
    const text = printed.join("\n");
    // Newest-meeting header with the absolute folder path + capped utterances.
    assert.ok(text.includes("voice-a — 1 meeting(s) total, talk 1m 40s"));
    assert.ok(text.includes(join(root, "2026-08-01_10-00-alpha")));
    assert.ok(text.includes("[10:01:40] четыре"));
    assert.ok(!text.includes("[10:02:10] пять"));
    assert.ok(text.includes("+1 more in this meeting"));
    assert.ok(text.includes('Named voice-a → "Иван", backfilled 1/1 meeting(s).'));
    // Backfill really patched the transcript; both voices prompted exactly once.
    const transcript = readFileSync(join(root, "2026-08-01_10-00-alpha", "transcript.md"), "utf-8");
    assert.ok(transcript.includes("**[10:00:10] Иван:** раз"));
    assert.equal(text.split("Name (Enter = skip").length - 1, 2);
    const registry = JSON.parse(readFileSync(regPath, "utf-8"));
    assert.equal(registry.speakers.find((s: RegistrySpeaker) => s.id === "voice-b").name, null);
  });

  it("expands: m pages through meetings, then restarts the pages with more utterances", async () => {
    const A = entry("voice-a", normalize(vec(1)));
    await saveRegistry({ version: 1, speakers: [A] }, regPath);
    const lines = Array.from({ length: 6 }, (_, i) => `**[10:0${i}:10] Speaker 1:** фраза ${i + 1}`);
    writeMeeting(root, {
      dir: "2026-08-01_10-00-alpha",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
      transcriptLines: lines,
    });
    for (const day of ["03", "02", "01"]) {
      writeMeeting(root, {
        dir: `2026-07-${day}_10-00-older`,
        registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
        segments: [{ speaker: "Speaker 1" }],
        transcriptLines: [`**[09:00:1${day.slice(-1)}] Speaker 1:** старая ${day}`],
      });
    }
    // A newest-but-silent meeting: paged to the tail, after meetings with lines.
    writeMeeting(root, {
      dir: "2026-09-01_09-00-silent",
      registry: { "Speaker 1": { globalSpeakerId: "voice-a", matchedName: null } },
      segments: [{ speaker: "Speaker 1" }],
    });

    const printed: string[] = [];
    await runSpeakersReview(
      { outputDir: root, registryPath: regPath },
      "voice-a",
      { ...fakeReadline(["m", "m", "q"], (l) => printed.push(l)) },
    );
    const text = printed.join("\n");
    // First view caps at the 3 newest meetings that have utterances; the oldest
    // one appears only after the first m…
    const firstPrompt = text.indexOf("Name (Enter = skip");
    assert.ok(firstPrompt > 0);
    assert.ok(!text.slice(0, firstPrompt).includes("2026-07-01_10-00-older"));
    assert.ok(text.includes("2026-07-01_10-00-older"));
    assert.ok(text.includes("старая 01"));
    // …and the second m restarts the pages with doubled utterances per meeting.
    assert.ok(text.includes("(all 5 meeting(s) shown"));
    assert.ok(text.includes("фраза 6"));
    // The silent meeting is still reachable, but strictly after meetings with lines.
    assert.ok(text.indexOf("(no transcript lines") > text.indexOf("старая 01"));
  });

  it("rejects unknown start ids and reports voices without meeting references", async () => {
    await saveRegistry({ version: 1, speakers: [entry("a", normalize(vec(1))), entry("z", normalize(vec(2)))] }, regPath);
    writeMeeting(root, { dir: "2026-08-01_10-00-alpha", registry: { "Speaker 1": { globalSpeakerId: "a", matchedName: null } } });

    await assert.rejects(
      () => runSpeakersReview({ outputDir: root, registryPath: regPath }, "missing", fakeReadline([], () => {})),
      /No registry speaker/,
    );

    const printed: string[] = [];
    const outcome = await runSpeakersReview(
      { outputDir: root, registryPath: regPath },
      "z",
      { ...fakeReadline(["q"], (l) => printed.push(l)) },
    );
    assert.deepEqual(outcome, { named: [], skipped: 0, remaining: 0 });
    assert.ok(printed.join("\n").includes("No scanned meeting references z"));
  });
});
