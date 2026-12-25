import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadRegistry,
  saveRegistry,
  cosineSimilarity,
  matchSpeaker,
  matchSelf,
  selfScore,
  matchSpeakerRanked,
  registerSpeaker,
  applyRegistryToSpeakers,
  forgetSpeaker,
  emptyRegistry,
  matchesLogPath,
  appendMatchesLog,
  centroidsOf,
  l2Normalize,
  isValidEmbedding,
  EMA_ALPHA,
  type SpeakerRegistry,
  type RegistrySpeaker,
} from "./speaker-registry.js";

function makeTmpDir(): string {
  const dir = join(tmpdir(), `meet-test-registry-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

describe("cosineSimilarity", () => {
  it("returns 1 for identical vectors", () => {
    const v = normalize(vec(1));
    assert.ok(Math.abs(cosineSimilarity(v, v) - 1) < 1e-9);
  });

  it("returns 0 for orthogonal vectors", () => {
    const a = Array.from({ length: 256 }, (_, i) => i === 0 ? 1 : 0);
    const b = Array.from({ length: 256 }, (_, i) => i === 1 ? 1 : 0);
    assert.ok(Math.abs(cosineSimilarity(a, b)) < 1e-9);
  });

  it("returns 0 when one vector is all-zero (no NaN)", () => {
    assert.equal(cosineSimilarity(Array(256).fill(0), normalize(vec(3))), 0);
  });

  it("rejects differing lengths", () => {
    assert.equal(cosineSimilarity(normalize(vec(1)), normalize(vec(1, 255))), 0);
  });
});

describe("matchSpeaker", () => {
  it("returns the nearest entry above threshold", () => {
    const target = normalize(vec(1));
    const near = normalize(vec(1).map((x) => x + 0.01));
    const far = normalize(vec(99));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "far", name: "Far", embedding: far, backend: "diarizer-manager", createdAt: "2026-01-01T00:00:00.000Z", sourceMeetingId: "m0", matchCount: 0 },
        { id: "near", name: "Near", embedding: near, backend: "diarizer-manager", createdAt: "2026-01-02T00:00:00.000Z", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    const m = matchSpeaker(target, registry, 0.75, "diarizer-manager");
    assert.equal(m?.speaker.id, "near");
    assert.ok(m!.score >= 0.75);
  });

  it("returns null when best score is below threshold", () => {
    const target = normalize(vec(1));
    const other = normalize(vec(50));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "other", name: null, embedding: other, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    assert.equal(matchSpeaker(target, registry, 0.99, "diarizer-manager"), null);
  });

  it("returns null on an empty registry", () => {
    assert.equal(matchSpeaker(vec(1), emptyRegistry(), 0.5, "diarizer-manager"), null);
  });

  it("is backend-scoped: identical embedding under a different backend does NOT match", () => {
    const v = normalize(vec(1));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "vbx", name: "X", embedding: v, backend: "vbx-offline", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    // Same embedding, but querying as the online backend -> no match.
    assert.equal(matchSpeaker(v, registry, 0.5, "diarizer-manager"), null);
    // Same backend -> matches.
    assert.equal(matchSpeaker(v, registry, 0.5, "vbx-offline")?.speaker.id, "vbx");
  });

  it("never matches a quarantined entry", () => {
    const v = normalize(vec(1));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "q", name: "Q", embedding: v, backend: "diarizer-manager", quarantined: true, createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    assert.equal(matchSpeaker(v, registry, 0.5, "diarizer-manager"), null);
  });
});

describe("registerSpeaker", () => {
  it("pushes a new unnamed entry with a stable id and stamps the backend", () => {
    const registry = emptyRegistry();
    const emb = normalize(vec(2));
    const s = registerSpeaker(emb, "meet-abc", registry, "diarizer-manager");
    assert.equal(registry.speakers.length, 1);
    assert.equal(s.name, null);
    assert.equal(s.backend, "diarizer-manager");
    assert.equal(s.sourceMeetingId, "meet-abc");
    assert.equal(s.matchCount, 0);
    assert.ok(s.id.length > 0);
    assert.equal(s.embedding, emb);
    assert.equal(s.isSelf, undefined);
  });

  it("sets isSelf: true only when explicitly requested, omitting the field otherwise", () => {
    const registry = emptyRegistry();
    const s = registerSpeaker(normalize(vec(3)), "meet-abc", registry, "diarizer-manager", () => new Date(), true);
    assert.equal(s.isSelf, true);
  });
});

describe("matchSelf", () => {
  it("matches only isSelf-flagged entries, ignoring regular ones above the same threshold", () => {
    const target = normalize(vec(1));
    const near = normalize(vec(1).map((x) => x + 0.01));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "regular", name: null, embedding: near, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    assert.equal(matchSelf(target, registry, 0.75, "diarizer-manager"), null);

    registry.speakers.push({ id: "self", name: null, embedding: near, isSelf: true, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 });
    const m = matchSelf(target, registry, 0.75, "diarizer-manager");
    assert.equal(m?.speaker.id, "self");
  });

  it("is backend-scoped and never matches a quarantined self entry", () => {
    const v = normalize(vec(1));
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "self-other-backend", name: null, embedding: v, isSelf: true, backend: "vbx-offline", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
        { id: "self-quarantined", name: null, embedding: v, isSelf: true, quarantined: true, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      ],
    };
    assert.equal(matchSelf(v, registry, 0.5, "diarizer-manager"), null);
  });
});

describe("selfScore", () => {
  const self = normalize(vec(1));
  const withSelf = (): SpeakerRegistry => ({
    version: 1,
    speakers: [
      { id: "regular", name: null, embedding: normalize(vec(2)), backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
      { id: "self", name: null, embedding: self, isSelf: true, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0 },
    ],
  });

  it("returns the cosine to the self print even when it is far below any match threshold", () => {
    const registry = withSelf();
    // The print plus an orthogonal component, sized for a chosen cosine.
    const orthogonal = normalize(self.map((x, i) => (i === 0 ? 1 : 0) - self[0] * x));
    const nearButUnder = normalize(self.map((x, i) => x + (4 / 3) * orthogonal[i]));
    assert.equal(matchSelf(nearButUnder, registry, 0.75, "diarizer-manager"), null);
    const score = selfScore(nearButUnder, registry, "diarizer-manager");
    assert.ok(score !== null && Math.abs(score - 0.6) < 1e-9);

    const far = normalize(self.map((x, i) => x + 9 * orthogonal[i]));
    assert.ok(Math.abs((selfScore(far, registry, "diarizer-manager") ?? NaN) - cosineSimilarity(far, self)) < 1e-9);
  });

  it("ignores regular entries that sit closer to the cluster than the self print does", () => {
    const registry = withSelf();
    const nearRegular = normalize(vec(2).map((x) => x + 0.01));
    const score = selfScore(nearRegular, registry, "diarizer-manager");
    assert.ok(score !== null && Math.abs(score - cosineSimilarity(nearRegular, self)) < 1e-9);
  });

  it("is null for an unusable embedding, no self print, another backend or a quarantined self", () => {
    const registry = withSelf();
    assert.equal(selfScore(undefined, registry, "diarizer-manager"), null);
    assert.equal(selfScore([0.1, 0.2], registry, "diarizer-manager"), null);
    assert.equal(selfScore(self, emptyRegistry(), "diarizer-manager"), null);
    assert.equal(selfScore(self, registry, "vbx-offline"), null);
    registry.speakers[1].quarantined = true;
    assert.equal(selfScore(self, registry, "diarizer-manager"), null);
  });
});

describe("applyRegistryToSpeakers", () => {
  it("registers fresh voices on first meeting (no overrides, unnamed)", () => {
    const registry = emptyRegistry();
    const emb1 = normalize(vec(1));
    const emb2 = normalize(vec(2));
    const embs = new Map([["Speaker 1", emb1], ["Speaker 2", emb2]]);

    const res = applyRegistryToSpeakers(embs, "meet-a", registry, 0.75, "diarizer-manager");

    assert.equal(registry.speakers.length, 2);
    assert.equal(res.labelOverrides.size, 0);
    assert.equal(res.speakerMeta.size, 2);
    assert.equal(res.speakerMeta.get("Speaker 1")!.fresh, true);
    assert.equal(res.speakerMeta.get("Speaker 1")!.matchedName, null);
    assert.equal(res.matches.length, 2);
  });

  it("re-matching the same embedding bumps matchCount and does not duplicate", () => {
    const registry = emptyRegistry();
    const emb = normalize(vec(1));
    const embs = () => new Map([["Speaker 1", emb]]);

    applyRegistryToSpeakers(embs(), "meet-a", registry, 0.75, "diarizer-manager");
    applyRegistryToSpeakers(embs(), "meet-b", registry, 0.75, "diarizer-manager");

    assert.equal(registry.speakers.length, 1);
    assert.equal(registry.speakers[0].matchCount, 1);
  });

  it("two meetings with the same voice: second auto-labels with the first's name after rename", () => {
    const registry = emptyRegistry();
    const emb = normalize(vec(1));
    const embs = () => new Map([["Speaker 1", emb]]);

    // Meeting 1: voice V registers unnamed.
    applyRegistryToSpeakers(embs(), "meet-a", registry, 0.75, "diarizer-manager");
    // Simulate `meet rename` writing a name into the registry entry.
    registry.speakers[0].name = "Женя";

    // Meeting 2: same voice -> match -> auto-applies the name.
    const res = applyRegistryToSpeakers(embs(), "meet-b", registry, 0.75, "diarizer-manager");

    assert.equal(res.labelOverrides.get("Speaker 1"), "Женя");
    assert.equal(res.speakerMeta.get("Speaker 1")!.matchedName, "Женя");
    assert.equal(res.speakerMeta.get("Speaker 1")!.fresh, false);
    assert.equal(registry.speakers[0].matchCount, 1);
  });

  it("backend flip: prior-backend entries get quarantined and the same voice re-registers fresh", () => {
    const registry = emptyRegistry();
    const emb = normalize(vec(1));
    const embs = () => new Map([["Speaker 1", emb]]);

    // Register under the online backend.
    applyRegistryToSpeakers(embs(), "meet-a", registry, 0.75, "diarizer-manager");
    const oldId = registry.speakers[0].id;

    // Flip backend: retire all diarizer-manager entries (quarantineByBackend
    // was removed as dead code — the flip path that would have called it
    // doesn't exist yet — but quarantined entries must still never match).
    for (const s of registry.speakers) s.quarantined = true;
    assert.equal(registry.speakers[0].quarantined, true);

    // Same voice, now under vbx-offline, must NOT match the quarantined entry.
    const res = applyRegistryToSpeakers(embs(), "meet-b", registry, 0.75, "vbx-offline");
    assert.equal(res.speakerMeta.get("Speaker 1")!.fresh, true);
    assert.notEqual(res.speakerMeta.get("Speaker 1")!.globalSpeakerId, oldId);
    assert.equal(registry.speakers.length, 2);
  });

  it("does not collapse two same-run speakers that both match one named entry", () => {
    // Realistic failure mode: two diarized speakers happen to clear threshold
    // against the same pre-existing named entry. Without the claimed-set guard,
    // both inherit "Alex" and the same globalSpeakerId, collapsing two voices
    // diarization had asserted were distinct. Map iteration is insertion order,
    // so "Speaker 1" processes first.
    const registry = emptyRegistry();
    const existing = normalize(vec(1));
    registry.speakers.push({
      id: "existing", name: "Alex", embedding: existing, backend: "diarizer-manager",
      createdAt: "2026-01-01T00:00:00.000Z", sourceMeetingId: "m0", matchCount: 0,
    });
    const emb1 = normalize(vec(1).map((x) => x + 0.001));   // cos ≈ 1.0 with existing
    const emb2 = normalize(vec(1).map((x) => x + 0.002));   // cos ≈ 1.0 with existing
    const embs = new Map([["Speaker 1", emb1], ["Speaker 2", emb2]]);

    const res = applyRegistryToSpeakers(embs, "meet-a", registry, 0.75, "diarizer-manager");

    assert.equal(res.labelOverrides.size, 1);
    assert.equal(res.labelOverrides.get("Speaker 1"), "Alex");
    assert.equal(res.speakerMeta.get("Speaker 1")!.globalSpeakerId, "existing");
    // Speaker 2 must NOT have matched the same identity — registers fresh.
    assert.equal(res.speakerMeta.get("Speaker 2")!.fresh, true);
    assert.notEqual(res.speakerMeta.get("Speaker 2")!.globalSpeakerId, "existing");
    assert.equal(registry.speakers.length, 2);
  });

  it("seedExcludeIds keeps a cluster from matching a pre-excluded entry (e.g. the recording user's own isSelf voiceprint)", () => {
    // Mirrors runMicDiarizationStep: the "other speaker" matching pass must
    // never be able to match the self entry, even if cosine clears threshold
    // (which shouldn't normally happen, but defense in depth).
    const registry = emptyRegistry();
    const selfEntry = registerSpeaker(normalize(vec(1)), "meet-a", registry, "diarizer-manager", () => new Date(), true);
    const closeToSelf = normalize(vec(1).map((x) => x + 0.001)); // cos ≈ 1.0 with selfEntry
    const embs = new Map([["Speaker 1", closeToSelf]]);

    const res = applyRegistryToSpeakers(embs, "meet-b", registry, 0.75, "diarizer-manager", () => new Date(), new Set([selfEntry.id]));

    assert.equal(res.speakerMeta.get("Speaker 1")!.fresh, true);
    assert.notEqual(res.speakerMeta.get("Speaker 1")!.globalSpeakerId, selfEntry.id);
    assert.equal(registry.speakers.length, 2);
  });

  it("does not match a speaker against a fresh same-run registration", () => {
    // Empty registry, two near-identical embeddings (cos > threshold). Without
    // the guard, Speaker 2 would match Speaker 1's just-registered entry. The
    // guard prevents same-run matches even on registrations, not just on
    // matches against pre-existing entries.
    const registry = emptyRegistry();
    const emb1 = normalize(vec(1));
    const emb2 = normalize(vec(1).map((x) => x + 0.001));   // cos ≈ 1.0 with emb1
    const embs = new Map([["Speaker 1", emb1], ["Speaker 2", emb2]]);

    const res = applyRegistryToSpeakers(embs, "meet-a", registry, 0.75, "diarizer-manager");

    assert.equal(res.speakerMeta.get("Speaker 1")!.fresh, true);
    assert.equal(res.speakerMeta.get("Speaker 2")!.fresh, true);
    assert.notEqual(
      res.speakerMeta.get("Speaker 1")!.globalSpeakerId,
      res.speakerMeta.get("Speaker 2")!.globalSpeakerId,
    );
    assert.equal(registry.speakers.length, 2);
  });
});

describe("forgetSpeaker", () => {
  it("drops the entry with the matching id", () => {
    const registry = emptyRegistry();
    const s = registerSpeaker(normalize(vec(1)), "m", registry, "diarizer-manager");
    assert.equal(forgetSpeaker(registry, s.id), true);
    assert.equal(registry.speakers.length, 0);
  });

  it("returns false for an unknown id", () => {
    assert.equal(forgetSpeaker(emptyRegistry(), "nope"), false);
  });

  it("a forgotten voice re-registers fresh on the next finalize", () => {
    const registry = emptyRegistry();
    const emb = normalize(vec(1));
    const embs = () => new Map([["Speaker 1", emb]]);
    const r1 = applyRegistryToSpeakers(embs(), "m1", registry, 0.75, "diarizer-manager");
    forgetSpeaker(registry, r1.speakerMeta.get("Speaker 1")!.globalSpeakerId);
    const r2 = applyRegistryToSpeakers(embs(), "m2", registry, 0.75, "diarizer-manager");
    assert.equal(r2.speakerMeta.get("Speaker 1")!.fresh, true);
  });
});

describe("registry persistence", () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTmpDir();
  });

  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it("loadRegistry returns empty when the file is missing", () => {
    const reg = loadRegistry(join(dir, "registry.json"));
    assert.deepEqual(reg, emptyRegistry());
  });

  it("loadRegistry returns empty on corrupt JSON", () => {
    const path = join(dir, "registry.json");
    writeFileSync(path, "{not json", "utf-8");
    assert.deepEqual(loadRegistry(path), emptyRegistry());
  });

  it("saveRegistry -> loadRegistry round-trips speakers", async () => {
    const path = join(dir, "registry.json");
    const reg = emptyRegistry();
    registerSpeaker(normalize(vec(1)), "m1", reg, "diarizer-manager");
    await saveRegistry(reg, path);
    const loaded = loadRegistry(path);
    assert.equal(loaded.speakers.length, 1);
    assert.equal(loaded.speakers[0].backend, "diarizer-manager");
  });

  it("saveRegistry -> loadRegistry round-trips isSelf", async () => {
    const path = join(dir, "registry.json");
    const reg = emptyRegistry();
    registerSpeaker(normalize(vec(1)), "m1", reg, "diarizer-manager", () => new Date(), true);
    await saveRegistry(reg, path);
    const loaded = loadRegistry(path);
    assert.equal(loaded.speakers[0].isSelf, true);
  });

  it("saveRegistry is idempotent on re-run (atomic write, no duplication)", async () => {
    const path = join(dir, "registry.json");
    const reg = emptyRegistry();
    registerSpeaker(normalize(vec(1)), "m1", reg, "diarizer-manager");
    await saveRegistry(reg, path);
    await saveRegistry(reg, path);
    const loaded = loadRegistry(path);
    assert.equal(loaded.speakers.length, 1);
  });

  it("makes an existing registry parent directory private", async () => {
    chmodSync(dir, 0o755);
    await saveRegistry(emptyRegistry(), join(dir, "registry.json"));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it("loadRegistry drops entries with non-array/empty embeddings or missing id/backend", () => {
    // A hand-edited or partially-corrupt registry: validate per-entry at load
    // so cosineSimilarity never sees a null embedding and `meet speakers list`
    // keeps working. The good row survives; every malformed row is dropped.
    const path = join(dir, "registry.json");
    const raw = {
      version: 1,
      speakers: [
        { id: "good", name: null, embedding: normalize(vec(1)), backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "null-emb", name: null, embedding: null, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "missing-emb", name: null, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { name: null, embedding: [0.1], backend: "diarizer-manager" },
        { id: "empty-emb", name: null, embedding: [], backend: "diarizer-manager" },
        { id: "no-backend", name: null, embedding: [0.1] },
      ],
    };
    writeFileSync(path, JSON.stringify(raw), "utf-8");

    const loaded = loadRegistry(path);
    assert.equal(loaded.speakers.length, 1);
    assert.equal(loaded.speakers[0].id, "good");
  });
});

describe("matches.log", () => {
  let dir: string;

  beforeEach(() => {
    dir = makeTmpDir();
  });

  afterEach(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it("matchesLogPath sits next to the registry file", () => {
    assert.equal(matchesLogPath(join(dir, "registry.json")), join(dir, "matches.log"));
  });

  it("appendMatchesLog appends lines without overwriting", async () => {
    const path = join(dir, "matches.log");
    await appendMatchesLog(path, ["line one", "line two"]);
    await appendMatchesLog(path, ["line three"]);
    const content = readFileSync(path, "utf-8");
    assert.match(content, /line one\nline two\nline three\n/);
  });

  it("makes an existing matches log parent directory private", async () => {
    chmodSync(dir, 0o755);
    await appendMatchesLog(join(dir, "matches.log"), ["line"]);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  });

  it("appendMatchesLog is a no-op for an empty list (does not create the file)", async () => {
    const path = join(dir, "matches.log");
    await appendMatchesLog(path, []);
    assert.equal(existsSync(path), false);
  });
});

describe("multi-centroid voices", () => {
  function basis(i: number, dim = 256): number[] {
    const v = Array<number>(dim).fill(0);
    v[i] = 1;
    return v;
  }

  // Unit vector at `cosTarget` cosine from `from`, assuming from/to are
  // orthonormal basis vectors.
  function mixAt(cosTarget: number, from: number[], to: number[]): number[] {
    const sin = Math.sqrt(Math.max(0, 1 - cosTarget * cosTarget));
    return from.map((x, i) => x * cosTarget + to[i] * sin);
  }

  function row(id: string, embedding: number[], extra: Partial<RegistrySpeaker> = {}): RegistrySpeaker {
    return { id, name: null, embedding, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0, ...extra };
  }

  it("centroidsOf falls back to [embedding] when centroids are absent/invalid", () => {
    const legacy = row("a", basis(0));
    assert.deepEqual(centroidsOf(legacy), [legacy.embedding]);
    const broken = row("b", basis(0), { centroids: [[0.1], []] });
    assert.deepEqual(centroidsOf(broken), [broken.embedding]);
  });

  it("matchSpeaker matches via any centroid, not just embedding", () => {
    const target = basis(1);
    const registry: SpeakerRegistry = {
      version: 1,
      speakers: [row("a", basis(0), { centroids: [basis(0), target] })],
    };
    const m = matchSpeaker(target, registry, 0.75, "diarizer-manager");
    assert.equal(m?.speaker.id, "a");
    assert.ok(m!.score > 0.999);
  });

  it("loadRegistry accepts a hand-written centroids-only row and heals embedding on save", async () => {
    const dir = makeTmpDir();
    try {
      const path = join(dir, "registry.json");
      writeFileSync(path, JSON.stringify({
        version: 1,
        speakers: [{ id: "c-only", name: null, embedding: null, centroids: [basis(0)], backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 }],
      }), "utf-8");
      const loaded = loadRegistry(path);
      assert.equal(loaded.speakers.length, 1);
      assert.equal(matchSpeaker(basis(0), loaded, 0.75, "diarizer-manager")?.speaker.id, "c-only");
      await saveRegistry(loaded, path);
      const reloaded = loadRegistry(path);
      assert.ok(isValidEmbedding(reloaded.speakers[0].embedding));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saveRegistry -> loadRegistry round-trips centroids", async () => {
    const dir = makeTmpDir();
    try {
      const path = join(dir, "registry.json");
      const reg = emptyRegistry();
      reg.speakers.push(row("a", basis(0), { centroids: [basis(0), basis(1)] }));
      await saveRegistry(reg, path);
      const loaded = loadRegistry(path);
      assert.equal(loaded.speakers[0].centroids?.length, 2);
      assert.deepEqual(loaded.speakers[0].centroids![1], basis(1));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("matchSpeakerRanked", () => {
  const v = () => Array.from({ length: 256 }, (_, i) => ((i * 13) % 97) / 100);

  it("returns nulls for an empty registry", () => {
    assert.deepEqual(matchSpeakerRanked(v(), emptyRegistry(), 0.75, "diarizer-manager"), { best: null, second: null });
  });

  it("returns nulls for an invalid embedding", () => {
    const reg = emptyRegistry();
    reg.speakers.push({ id: "a", name: null, embedding: v(), backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 });
    assert.deepEqual(matchSpeakerRanked([0.5], reg, 0.75, "diarizer-manager"), { best: null, second: null });
  });

  it("orders best before second deterministically, honoring excludeIds and backend scope", () => {
    const target = Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0));
    const tilt = target.map((x, i) => (i === 1 ? 0.2 : x)); // slightly less similar
    const reg: SpeakerRegistry = {
      version: 1,
      speakers: [
        { id: "b-near", name: null, embedding: target, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "a-near", name: null, embedding: target.map((x) => x), backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "tilt", name: null, embedding: tilt, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "vbx", name: null, embedding: target, backend: "vbx-offline", createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
        { id: "quar", name: null, embedding: target, backend: "diarizer-manager", quarantined: true, createdAt: "x", sourceMeetingId: "m", matchCount: 0 },
      ],
    };
    const ranked = matchSpeakerRanked(target, reg, 0.75, "diarizer-manager");
    assert.equal(ranked.best!.score, ranked.second!.score);
    // Perfect tie between identical rows resolves by id: "a-near" < "b-near".
    assert.equal(ranked.best!.speaker.id, "a-near");
    assert.equal(ranked.second!.speaker.id, "b-near");

    const excluded = matchSpeakerRanked(target, reg, 0.75, "diarizer-manager", new Set(["a-near"]));
    assert.equal(excluded.best!.speaker.id, "b-near");
    assert.equal(excluded.second!.speaker.id, "tilt");
  });
});

describe("applyRegistryToSpeakers centroid adaptation", () => {
  function basis(i: number, dim = 256): number[] {
    const v = Array<number>(dim).fill(0);
    v[i] = 1;
    return v;
  }
  function mixAt(cosTarget: number, from: number[], to: number[]): number[] {
    const sin = Math.sqrt(Math.max(0, 1 - cosTarget * cosTarget));
    return from.map((x, i) => x * cosTarget + to[i] * sin);
  }
  function row(id: string, embedding: number[], extra: Partial<RegistrySpeaker> = {}): RegistrySpeaker {
    return { id, name: null, embedding, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0, ...extra };
  }

  it("confirmed match folds the sample into the nearest centroid by EMA", () => {
    const e1 = basis(0);
    const e2 = basis(1);
    const reg: SpeakerRegistry = { version: 1, speakers: [row("ann", e1, { name: "Ann" })] };
    const sample = mixAt(0.9, e1, e2); // comfortably above the default threshold
    const applied = applyRegistryToSpeakers(new Map([["Speaker 1", sample]]), "m1", reg, 0.75, "diarizer-manager");

    const ann = reg.speakers[0];
    const expectedCentroid = l2Normalize(e1.map((x, i) => EMA_ALPHA * x + (1 - EMA_ALPHA) * sample[i]));
    assert.ok(ann.centroids, "centroids list materialized");
    assert.ok(Math.abs(cosineSimilarity(ann.centroids![0], expectedCentroid) - 1) < 1e-9);
    assert.ok(Math.abs(cosineSimilarity(ann.embedding, expectedCentroid) - 1) < 1e-9);
    assert.equal(applied.labelOverrides.get("Speaker 1"), "Ann");
    assert.match(applied.matches[0], /matched "Ann"/);
  });

  it("keeps a below-threshold sample separate from a named profile", () => {
    const e1 = basis(0);
    const e2 = basis(1);
    const ann = row("ann", e1, { name: "Ann", centroids: [e1], matchCount: 3 });
    const before = structuredClone(ann);
    const reg: SpeakerRegistry = { version: 1, speakers: [ann] };
    const sample = mixAt(0.8, e1, e2);
    const applied = applyRegistryToSpeakers(new Map([["Speaker 1", sample]]), "m1", reg, 0.85, "diarizer-manager");

    assert.deepStrictEqual(ann, before);
    assert.equal(reg.speakers.length, 2);
    assert.equal(reg.speakers[1].name, null);
    assert.equal(applied.labelOverrides.has("Speaker 1"), false);
    assert.deepStrictEqual(applied.speakerMeta.get("Speaker 1"), {
      globalSpeakerId: reg.speakers[1].id, matchedName: null, score: 0.8, fresh: true,
    });
    assert.match(applied.matches[0], /registered \(unnamed\) @ 0\.8000/);
  });

  it("ambiguous near-miss registers fresh (two prior entries nearly equidistant)", () => {
    const e1 = basis(0);
    const e2 = basis(1);
    const reg: SpeakerRegistry = { version: 1, speakers: [row("a", e1), row("b", e2)] };
    // 0.70·e1 + 0.68·e2 normalized: ~0.717 to a, ~0.697 to b — margin < AMBIGUITY_MARGIN.
    const raw = e1.map((x, i) => x * 0.7 + e2[i] * 0.68);
    const sample = l2Normalize(raw);
    const applied = applyRegistryToSpeakers(new Map([["Speaker 1", sample]]), "m1", reg, 0.75, "diarizer-manager");

    assert.equal(reg.speakers.length, 3, "fresh entry created, neither prior widened");
    assert.equal(reg.speakers[0].centroids, undefined);
    assert.equal(applied.speakerMeta.get("Speaker 1")?.fresh, true);
  });

});
