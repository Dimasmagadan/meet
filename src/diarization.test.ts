import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { concatSysChunks, concatMicChunks, assignSpeakers, assignLabeledSpeakers, parseDiarizeOutput, buildSpeakerLabelMap, buildEmbeddingsByLabel, computeChunkOffsets, mergeMicClustersWithSys, type DiarSegment, type ChunkOffset } from "./diarization.js";
import { makeSineWav, makeSilentWav, readPcmSamples } from "./audio-metrics.js";
import type { TranscriptEntry } from "./types.js";

describe("concatSysChunks", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `meet-test-diarize-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  it("computes offsets for consecutive chunks", async () => {
    writeFileSync(join(testDir, "sys-001.wav"), makeSineWav(440, 16000)); // 1s
    writeFileSync(join(testDir, "sys-002.wav"), makeSineWav(440, 8000)); // 0.5s

    const { wavPath, offsets } = await concatSysChunks(testDir);

    assert.deepStrictEqual(offsets.get(1), { start: 0, end: 1 });
    assert.deepStrictEqual(offsets.get(2), { start: 1, end: 1.5 });

    const data = await readFile(wavPath);
    const samples = readPcmSamples(data);
    assert.strictEqual(samples.length, 16000 + 8000);
  });

  it("skips missing indices without desyncing later offsets", async () => {
    writeFileSync(join(testDir, "sys-001.wav"), makeSineWav(440, 16000)); // 1s
    // sys-002.wav intentionally missing (e.g. silence-gated and never written)
    writeFileSync(join(testDir, "sys-003.wav"), makeSineWav(440, 16000)); // 1s

    const { offsets } = await concatSysChunks(testDir);

    assert.deepStrictEqual(offsets.get(1), { start: 0, end: 1 });
    assert.strictEqual(offsets.has(2), false);
    // chunk 3 immediately follows chunk 1 in concat time, not at its own index * duration
    assert.deepStrictEqual(offsets.get(3), { start: 1, end: 2 });
  });

  it("handles a short last chunk", async () => {
    writeFileSync(join(testDir, "sys-001.wav"), makeSineWav(440, 16000)); // 1s
    writeFileSync(join(testDir, "sys-002.wav"), makeSineWav(440, 4000)); // 0.25s

    const { offsets } = await concatSysChunks(testDir);
    assert.deepStrictEqual(offsets.get(2), { start: 1, end: 1.25 });
  });

  it("ignores non-sys files and zero-data chunks", async () => {
    writeFileSync(join(testDir, "mic-001.wav"), makeSineWav(440, 16000));
    writeFileSync(join(testDir, "sys-001.wav"), makeSilentWav(0));
    writeFileSync(join(testDir, "sys-002.wav"), makeSineWav(440, 8000));

    const { offsets } = await concatSysChunks(testDir);
    assert.strictEqual(offsets.has(1), false);
    assert.deepStrictEqual(offsets.get(2), { start: 0, end: 0.5 });
  });

  it("uses the real byte count, not the header's claim, for a truncated chunk", async () => {
    // A chunk cut short mid-write (crash / full disk / aborted finalize) keeps
    // a header claiming the full duration. Trusting it over-read this chunk
    // and shifted every later chunk's cursorSeconds, so the diarizer's segment
    // times no longer lined up with the transcript.
    const full = makeSineWav(440, 16000); // 1s
    const truncated = full.subarray(0, full.length - 16000); // half the data gone
    writeFileSync(join(testDir, "sys-001.wav"), truncated);
    writeFileSync(join(testDir, "sys-002.wav"), makeSineWav(440, 16000)); // 1s

    const { offsets } = await concatSysChunks(testDir);

    assert.deepStrictEqual(offsets.get(1), { start: 0, end: 0.5 });
    assert.deepStrictEqual(offsets.get(2), { start: 0.5, end: 1.5 });
  });
});

describe("concatMicChunks", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `meet-test-diarize-mic-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  it("computes offsets for consecutive mic chunks, ignoring sys files", async () => {
    writeFileSync(join(testDir, "mic-001.wav"), makeSineWav(440, 16000)); // 1s
    writeFileSync(join(testDir, "mic-002.wav"), makeSineWav(440, 8000)); // 0.5s
    writeFileSync(join(testDir, "sys-001.wav"), makeSineWav(440, 16000));

    const { wavPath, offsets } = await concatMicChunks(testDir);

    assert.deepStrictEqual(offsets.get(1), { start: 0, end: 1 });
    assert.deepStrictEqual(offsets.get(2), { start: 1, end: 1.5 });
    assert.ok(wavPath.endsWith("mic-concat.wav"));

    const data = await readFile(wavPath);
    const samples = readPcmSamples(data);
    assert.strictEqual(samples.length, 16000 + 8000);
  });
});

describe("assignSpeakers", () => {
  const baseEntry = (chunkIndex: number): TranscriptEntry => ({
    source: "sys",
    chunkIndex,
    timestamp: "14:30:00",
    text: `chunk ${chunkIndex}`,
  });

  it("returns entries unchanged when there are no segments", () => {
    const entries = [baseEntry(1)];
    const result = assignSpeakers(entries, [], new Map());
    assert.deepStrictEqual(result, entries);
  });

  it("assigns the clean-overlap speaker", () => {
    const entries = [baseEntry(1)];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [{ start: 0, end: 15, speaker: "1" }];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, "Speaker 1");
  });

  it("picks the majority speaker on a split overlap", () => {
    const entries = [baseEntry(1)];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [
      { start: 0, end: 4, speaker: "1" },
      { start: 4, end: 15, speaker: "2" },
    ];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, "Speaker 2");
  });

  it("keeps a short reply from being attributed to the majority speaker in a timed segment", () => {
    const offsets = new Map<number, ChunkOffset>([[1, { start: 30, end: 60 }]]);
    const segments: DiarSegment[] = [
      { start: 30, end: 46, speaker: "1" },
      { start: 46, end: 47, speaker: "2" },
    ];
    const entries = [
      { ...baseEntry(1), text: "Согласуем? Нет.", chunkSpan: { fromMs: 0, toMs: 17000 } },
      { ...baseEntry(1), text: "Согласуем?", chunkSpan: { fromMs: 0, toMs: 16000 } },
      { ...baseEntry(1), text: "Нет.", chunkSpan: { fromMs: 16000, toMs: 17000 } },
    ];
    assert.deepStrictEqual(assignSpeakers(entries, segments, offsets), [
      { ...entries[0], speaker: "Unknown" },
      { ...entries[1], speaker: "Speaker 1" },
      { ...entries[2], speaker: "Speaker 2" },
    ]);
  });

  it("leaves speaker unset when overlap is below the threshold", () => {
    const entries = [baseEntry(1)];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    // Only 2s of 15s chunk overlaps a segment (~13%), below default 0.3 threshold
    const segments: DiarSegment[] = [{ start: 0, end: 2, speaker: "1" }];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, undefined);
  });

  it("respects a custom minOverlapRatio", () => {
    const entries = [baseEntry(1)];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [{ start: 0, end: 2, speaker: "1" }];
    const result = assignSpeakers(entries, segments, offsets, 0.1);
    assert.strictEqual(result[0].speaker, "Speaker 1");
  });

  it("renumbers speakers by first appearance in time, not by raw ID order", () => {
    const entries = [baseEntry(1), baseEntry(2)];
    const offsets = new Map<number, ChunkOffset>([
      [1, { start: 0, end: 15 }],
      [2, { start: 15, end: 30 }],
    ]);
    // Raw speaker "2" speaks first, so it should become "Speaker 1"
    const segments: DiarSegment[] = [
      { start: 0, end: 15, speaker: "2" },
      { start: 15, end: 30, speaker: "1" },
    ];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, "Speaker 1");
    assert.strictEqual(result[1].speaker, "Speaker 2");
  });

  it("passes through mic entries unchanged", () => {
    const entries: TranscriptEntry[] = [{ source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hi" }];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [{ start: 0, end: 15, speaker: "1" }];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, undefined);
  });

  it("passes through sys entries whose chunk is missing from offsets", () => {
    const entries = [baseEntry(5)];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [{ start: 0, end: 15, speaker: "1" }];
    const result = assignSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, undefined);
  });
});

describe("assignLabeledSpeakers", () => {
  const micEntry = (chunkIndex: number): TranscriptEntry => ({
    source: "mic",
    chunkIndex,
    timestamp: "14:30:00",
    text: `chunk ${chunkIndex}`,
  });

  it("uses the segment's speaker label as-is, without re-deriving via buildSpeakerLabelMap", () => {
    // "Me" is not a raw diarizer id like "1"/"2" — buildSpeakerLabelMap would
    // wrongly renumber it (e.g. "Speaker 1") if it ran again here. This is the
    // whole point of assignLabeledSpeakers vs. assignSpeakers.
    const entries = [micEntry(1), micEntry(2)];
    const offsets = new Map<number, ChunkOffset>([
      [1, { start: 0, end: 15 }],
      [2, { start: 15, end: 30 }],
    ]);
    const segments: DiarSegment[] = [
      { start: 0, end: 15, speaker: "Me" },
      { start: 15, end: 30, speaker: "Speaker 1" },
    ];
    const result = assignLabeledSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, "Me");
    assert.strictEqual(result[1].speaker, "Speaker 1");
  });

  it("only touches mic entries, leaving sys entries unchanged", () => {
    const entries: TranscriptEntry[] = [
      { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "sys" },
      micEntry(1),
    ];
    const offsets = new Map<number, ChunkOffset>([[1, { start: 0, end: 15 }]]);
    const segments: DiarSegment[] = [{ start: 0, end: 15, speaker: "Me" }];
    const result = assignLabeledSpeakers(entries, segments, offsets);
    assert.strictEqual(result[0].speaker, undefined);
    assert.strictEqual(result[1].speaker, "Me");
  });

  it("returns entries unchanged when there are no segments", () => {
    const entries = [micEntry(1)];
    const result = assignLabeledSpeakers(entries, [], new Map());
    assert.deepStrictEqual(result, entries);
  });
});

// Pins the Swift->Node diarize JSON contract: DiarizeCommand.swift emits a
// `segments` array plus an additive `embeddings` map keyed by raw speaker id.
// The parser must accept both, and stay backward-compatible with payloads that
// lack `embeddings` (older Swift builds). This is the acceptance seam guard for
// S1 — it runs without the Swift binary.
describe("parseDiarizeOutput (Swift->Node contract)", () => {
  it("parses segments + embeddings from a captured payload", () => {
    const payload = JSON.stringify({
      segments: [
        { start: 0, end: 5, speaker: "1" },
        { start: 5, end: 10, speaker: "2" },
      ],
      speakerCount: 2,
      durationMs: 10000,
      embeddings: {
        "1": Array.from({ length: 256 }, (_, i) => i * 0.01),
        "2": Array.from({ length: 256 }, (_, i) => 1 - i * 0.01),
      },
    });
    const result = parseDiarizeOutput(payload);
    assert.equal(result.segments.length, 2);
    assert.equal(result.segments[0].speaker, "1");
    assert.equal(Object.keys(result.embeddings).length, 2);
    assert.equal(result.embeddings["1"].length, 256);
    assert.equal(result.embeddings["2"].length, 256);
  });

  it("is backward-compatible: payload without embeddings yields empty map", () => {
    const payload = JSON.stringify({ segments: [{ start: 0, end: 5, speaker: "1" }] });
    const result = parseDiarizeOutput(payload);
    assert.equal(result.segments.length, 1);
    assert.deepEqual(result.embeddings, {});
  });

  it("is robust to missing segments (empty array, never undefined)", () => {
    const result = parseDiarizeOutput(JSON.stringify({ embeddings: { "1": [0.1] } }));
    assert.deepEqual(result.segments, []);
    assert.deepEqual(result.embeddings, {});
  });
});

// Embeddings arrive keyed by raw diarizer id ("1","2"); the relabel map produced
// from the raw segments is what lets finalize join them to canonical "Speaker N".
describe("buildSpeakerLabelMap", () => {
  it("maps raw ids to Speaker N by first appearance in time", () => {
    const segments: DiarSegment[] = [
      { start: 0, end: 5, speaker: "2" },
      { start: 5, end: 10, speaker: "1" },
    ];
    const map = buildSpeakerLabelMap(segments);
    assert.equal(map.get("2"), "Speaker 1");
    assert.equal(map.get("1"), "Speaker 2");
  });
});

describe("buildEmbeddingsByLabel", () => {
  it("keys embeddings by canonical Speaker N label", () => {
    const segments: DiarSegment[] = [
      { start: 0, end: 5, speaker: "2" },
      { start: 5, end: 10, speaker: "1" },
    ];
    const embeddings = { "1": [0.1, 0.2], "2": [0.3, 0.4] };
    const byLabel = buildEmbeddingsByLabel(segments, embeddings);
    assert.deepEqual(byLabel.get("Speaker 1"), [0.3, 0.4]);
    assert.deepEqual(byLabel.get("Speaker 2"), [0.1, 0.2]);
  });

  it("drops raw ids absent from segments (phantom identities) and empty vectors", () => {
    const segments: DiarSegment[] = [{ start: 0, end: 5, speaker: "1" }];
    const embeddings = { "1": [0.1], "3": [0.2], "4": [] };
    const byLabel = buildEmbeddingsByLabel(segments, embeddings);
    assert.equal(byLabel.size, 1);
    assert.deepEqual(byLabel.get("Speaker 1"), [0.1]);
  });
});

describe("computeChunkOffsets", () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(tmpdir(), `meet-test-chunk-offsets-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  it("matches concat offsets without building the concat wav", async () => {
    writeFileSync(join(testDir, "sys-001.wav"), makeSineWav(440, 16000)); // 1s
    writeFileSync(join(testDir, "sys-003.wav"), makeSineWav(440, 8000)); // 0.5s

    const offsets = await computeChunkOffsets(testDir, "sys");

    assert.deepStrictEqual(offsets.get(1), { start: 0, end: 1 });
    assert.deepStrictEqual(offsets.get(3), { start: 1, end: 1.5 });
    assert.equal(offsets.has(2), false);
  });
});

describe("mergeMicClustersWithSys", () => {
  const session = { startedAt: "2026-12-16T12:00:00Z", chunkDurationSeconds: 30 };
  const legacyClock = { session, captureTiming: new Map() };
  // 4 chunks of 30s per channel, no missing indices: chunk i -> [30i, 30(i+1)]
  const micOffsets = new Map<number, ChunkOffset>();
  const sysOffsets = new Map<number, ChunkOffset>();
  for (let i = 0; i < 4; i++) {
    micOffsets.set(i + 1, { start: i * 30, end: (i + 1) * 30 });
    sysOffsets.set(i + 1, { start: i * 30, end: (i + 1) * 30 });
  }

  const unit = (i: number): number[] => {
    const v = new Array(256).fill(0);
    v[i] = 1;
    return v;
  };

  it("labels self clusters as Me before anything else", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [{ start: 0, end: 60, speaker: "1" }],
      embeddings: { "1": unit(0) },
      micOffsets,
      sysOffsets,
      sysSegments: [{ start: 0, end: 30, speaker: "Speaker 1" }],
      sysCentroids: new Map([["Speaker 1", unit(0)]]),
      selfRawIds: new Set(["1"]),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("1"), "Me");
    assert.equal(result.adoptedLabels.size, 0);
  });

  it("adopts a sys label by voiceprint when the cluster centroid matches cleanly", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [{ start: 0, end: 60, speaker: "2" }],
      embeddings: { "2": unit(3) },
      micOffsets,
      sysOffsets,
      sysSegments: [
        { start: 0, end: 30, speaker: "Speaker 1" },
        { start: 30, end: 60, speaker: "Speaker 2" },
      ],
      sysCentroids: new Map([["Speaker 1", unit(3)], ["Speaker 2", unit(4)]]),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("2"), "Speaker 1");
    assert.ok(result.adoptedLabels.has("Speaker 1"));
  });

  it("falls through an ambiguous voiceprint to time-overlap adoption", () => {
    // Cluster centroid sits exactly between two sys centroids -> inconclusive
    // by voice, but its span sits entirely inside Speaker 1's playback.
    const mixed = unit(3).map((x, i) => (i === 4 ? x : x * 0.5));
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [{ start: 0, end: 60, speaker: "2" }],
      embeddings: { "2": mixed },
      micOffsets,
      sysOffsets,
      sysSegments: [
        { start: 0, end: 60, speaker: "Speaker 1" },
        { start: 60, end: 120, speaker: "Speaker 2" },
      ],
      sysCentroids: new Map([["Speaker 1", unit(3)], ["Speaker 2", unit(4)]]),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("2"), "Speaker 1");
  });

  it("adopts a sys label by time-overlap when the cluster speaks only during that speaker", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [{ start: 0, end: 60, speaker: "3" }],
      embeddings: { "3": new Array(256).fill(0.01) },
      micOffsets,
      sysOffsets,
      sysSegments: [{ start: 0, end: 60, speaker: "Speaker 1" }],
      sysCentroids: new Map([["Speaker 1", unit(0)]]),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("3"), "Speaker 1");
  });

  it("gives a fresh label to a cluster that only partially overlaps sys speech", () => {
    // Crosstalk guard: a voice on the mic for a full minute while the sys
    // speaker is audible for only a quarter of it is not that speaker's bleed.
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [{ start: 0, end: 60, speaker: "2" }],
      embeddings: { "2": new Array(256).fill(0.02) },
      micOffsets,
      sysOffsets,
      sysSegments: [{ start: 0, end: 15, speaker: "Speaker 1" }],
      sysCentroids: new Map([["Speaker 1", unit(0)]]),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("2"), "Speaker 2");
    assert.ok(result.freshLabels.has("Speaker 2"));
  });

  it("keeps a local voice separate from unrelated playback in the same legacy chunk", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      micOffsets,
      sysOffsets,
      segments: [{ start: 1, end: 3, speaker: "mic" }],
      sysSegments: [{ start: 20, end: 24, speaker: "Speaker 1" }],
      embeddings: {},
      sysCentroids: new Map(),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("mic"), "Speaker 2");
  });

  it("continues fresh numbering after the highest sys speaker number", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [
        { start: 0, end: 30, speaker: "1" },
        { start: 90, end: 120, speaker: "2" },
      ],
      embeddings: { "1": new Array(256).fill(0.03), "2": new Array(256).fill(0.04) },
      micOffsets,
      sysOffsets,
      sysSegments: [
        { start: 0, end: 30, speaker: "Speaker 1" },
        { start: 30, end: 60, speaker: "Speaker 2" },
      ],
      sysCentroids: new Map([["Speaker 1", unit(0)], ["Speaker 2", unit(1)]]),
      selfRawIds: new Set(["1"]),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("1"), "Me");
    assert.equal(result.labelByRaw.get("2"), "Speaker 3");
  });

  it("with no sys segments, numbers fresh clusters from 1 (old sys-dead behavior)", () => {
    const result = mergeMicClustersWithSys({
      ...legacyClock,
      segments: [
        { start: 0, end: 60, speaker: "1" },
        { start: 60, end: 120, speaker: "2" },
      ],
      embeddings: { "1": unit(5), "2": unit(6) },
      micOffsets,
      sysOffsets,
      sysSegments: [],
      sysCentroids: new Map(),
      selfRawIds: new Set(["1"]),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("1"), "Me");
    assert.equal(result.labelByRaw.get("2"), "Speaker 1");
    assert.equal(result.adoptedLabels.size, 0);
  });

  it("uses the capture clock after a pause and across different chunk indices", () => {
    const start = Date.parse(session.startedAt);
    const result = mergeMicClustersWithSys({
      session,
      captureTiming: new Map([
        ["mic-002.wav", [{ sampleOffset: 0, unixMs: start + 30000 }, { sampleOffset: 16000, unixMs: start + 62000 }]],
        ["sys-002.wav", [{ sampleOffset: 0, unixMs: start + 30000 }]],
        ["sys-003.wav", [{ sampleOffset: 0, unixMs: start + 60000 }]],
      ]),
      segments: [{ start: 0.9, end: 3, speaker: "mic" }],
      embeddings: {},
      micOffsets: new Map([[2, { start: 0, end: 3 }]]),
      sysOffsets: new Map([[2, { start: 0, end: 30 }], [3, { start: 30, end: 60 }]]),
      sysSegments: [
        { start: 0, end: 30, speaker: "Speaker 1" },
        { start: 32, end: 34, speaker: "Speaker 2" },
      ],
      sysCentroids: new Map(),
      selfRawIds: new Set(),
      voiceThreshold: 0.75,
    });
    assert.equal(result.labelByRaw.get("mic"), "Speaker 2");
  });
});
