import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseResults, mergeRecoveryEntries, runDiarizationStep, runMicDiarizationStep, applyLabelOverridesToTalkTime, filterStoredEntriesByAudio, finalizeSession, deriveMicSegmented, createDebouncedProgressWriter, warnSysChannelDead, dropSplitMicEcho, type MicDiarizationRecord } from "./finalize.js";
import type { CaptureTiming } from "./capture-timing.js";
import { entriesFromSession, formatRecordingTimestamp } from "./assembler.js";
import { computeTalkTime } from "./talk-time.js";
import { setSessionsDirForTest } from "./locks.js";
import { loadRegistry, registerSpeaker, saveRegistry } from "./speaker-registry.js";
import { writeAtomic } from "./storage.js";
import { appendPostFinalizeNote } from "./summary.js";
import { makeBurstWav, makeSilentWav, makeSineWav } from "./audio-metrics.js";
import { DEFAULT_CONFIG } from "./types.js";
import type { EntryRecord, TranscriptEntry, Session, Config } from "./types.js";
import type { TalkTimeStats } from "./talk-time.js";
import type { DiarSegment } from "./diarization.js";

test("buildBaseResults", async (t) => {
  await t.test("stored entries.jsonl text is used when nothing else has it", () => {
    const stored: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "00:00:00", text: "hello from storage", rmsDb: -40 },
    ];
    const result = buildBaseResults(stored, [], new Map());
    assert.equal(result.get("mic-001"), "hello from storage");
  });

  await t.test("live results win over stored text for the same chunk", () => {
    const stored: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "00:00:00", text: "stale stored text", rmsDb: -40 },
    ];
    const live = new Map([["mic-001", "fresh live text"]]);
    const result = buildBaseResults(stored, [], live);
    assert.equal(result.get("mic-001"), "fresh live text");
  });

  await t.test("markdown fallback wins over stored text but loses to live results", () => {
    const stored: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "00:00:00", text: "stored", rmsDb: -40 },
      { source: "mic", index: 2, timestamp: "00:00:15", text: "stored2", rmsDb: -40 },
    ];
    const fallback: TranscriptEntry[] = [
      { source: "mic", chunkIndex: 1, timestamp: "00:00:00", text: "from markdown" },
    ];
    const live = new Map([["mic-002", "from live"]]);
    const result = buildBaseResults(stored, fallback, live);
    assert.equal(result.get("mic-001"), "from markdown");
    assert.equal(result.get("mic-002"), "from live");
  });

  await t.test("empty-text stored records are ignored (silent chunks)", () => {
    const stored: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "00:00:00", text: "", rmsDb: -80 },
    ];
    const result = buildBaseResults(stored, [], new Map());
    assert.equal(result.has("mic-001"), false);
  });

  await t.test("chunks that were live-transcribed but absent from this run's drain still surface via stored text", () => {
    // This is the F1 scenario: chunks 1-5 were transcribed by the recorder's own
    // live pipeline (recorded to entries.jsonl), not by this finalizer's drain.
    const stored: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "00:00:00", text: "chunk one", rmsDb: -40 },
      { source: "sys", index: 1, timestamp: "00:00:00", text: "chunk one sys", rmsDb: -40 },
      { source: "mic", index: 2, timestamp: "00:00:15", text: "chunk two", rmsDb: -40 },
    ];
    const result = buildBaseResults(stored, [], new Map());
    assert.equal(result.size, 3);
    assert.equal(result.get("mic-001"), "chunk one");
    assert.equal(result.get("sys-001"), "chunk one sys");
    assert.equal(result.get("mic-002"), "chunk two");
  });
});

test("mergeRecoveryEntries", async (t) => {
  // Regression for P1 finding #2: entriesFromSession only covers chunks listed
  // as done in processedChunks, so a crashed/partial run whose transcript.md
  // holds text for an unrecorded chunk dropped it whenever any JSONL record
  // existed. Markdown-only chunks must be folded back in per chunk.
  await t.test("recovers a markdown-only chunk missing from session entries", () => {
    const sessionEntries: TranscriptEntry[] = [
      { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "stored chunk" },
    ];
    const fallback: TranscriptEntry[] = [
      { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "stored chunk" },
      { source: "sys", chunkIndex: 2, timestamp: "14:30:15", text: "markdown-only chunk" },
    ];
    const baseResults = new Map([["sys-001", "stored chunk"]]);
    const merged = mergeRecoveryEntries(sessionEntries, fallback, baseResults);
    assert.strictEqual(merged.length, 2);
    assert.strictEqual(merged[1].chunkIndex, 2);
    assert.strictEqual(merged[1].text, "markdown-only chunk");
    assert.strictEqual(baseResults.get("sys-002"), "markdown-only chunk");
  });

  await t.test("does not duplicate already-covered chunks", () => {
    const sessionEntries: TranscriptEntry[] = [
      { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "live" },
    ];
    const fallback: TranscriptEntry[] = [
      { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "live" },
    ];
    const merged = mergeRecoveryEntries(sessionEntries, fallback, new Map([["mic-001", "live"]]));
    assert.strictEqual(merged.length, 1);
  });

  await t.test("restores snapshot speech spans while keeping new live text", () => {
    const snapshot: TranscriptEntry[] = [
      { source: "sys", chunkIndex: 1, timestamp: "14:30:01", text: "Согласуем?", speaker: "Speaker 1", chunkSpan: { fromMs: 1000, toMs: 1600 } },
      { source: "sys", chunkIndex: 1, timestamp: "14:30:02", text: "Нет.", speaker: "Speaker 2", chunkSpan: { fromMs: 2000, toMs: 2200 } },
      { source: "sys", chunkIndex: 2, timestamp: "14:30:30", text: "prior draft" },
    ];
    const live: TranscriptEntry = { ...snapshot[2], text: "new live text" };
    const reconstructed: TranscriptEntry = { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "Согласуем? Нет." };
    const merged = mergeRecoveryEntries([reconstructed, live], snapshot, new Map());
    assert.deepStrictEqual(merged, [snapshot[0], snapshot[1], live]);
  });
});

test("filterStoredEntriesByAudio", async (t) => {
  const makeSession = (sessionDir: string): Session => ({
    id: "test-session",
    title: "Test",
    mode: "full",
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 15,
    sessionDir,
    outputFile: join(sessionDir, "transcript.md"),
    capturePid: null,
    status: "finalizing",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: false,
    tags: [],
  });

  // Regression for P1 finding #2: a chunk with no entries.jsonl record (crashed
  // mid-run) must be judged by analyzing its actual WAV, not assumed silent.
  await t.test("analyzes the WAV directly when a chunk has no stored RMS record", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      writeFileSync(join(sessionDir, "sys-001.wav"), makeSineWav(440, 16000, 16000, 0.9));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "recovered from markdown" },
      ];
      // Empty stored map: entries.jsonl has no record for this chunk at all.
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("still drops a chunk when the WAV itself is silent", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      writeFileSync(join(sessionDir, "sys-001.wav"), makeSilentWav(16000));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "hallucinated text" },
      ];
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, []);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("keeps below-threshold stored text when silenceGate is disabled", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "quiet text" },
      ];
      const config = { ...DEFAULT_CONFIG, silenceGate: false, sysRmsThresholdDb: -50 };
      const result = await filterStoredEntriesByAudio(entries, new Map([["sys-001", -51]]), makeSession(sessionDir), config);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("rechecks the samples before discarding a below-threshold stored reply", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const pattern = new Array<number>(1500).fill(0);
      pattern.fill(1, 600, 608);
      writeFileSync(join(sessionDir, "sys-001.wav"), makeBurstWav(pattern, 20, 16000, 440, 0.003));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "Да." },
      ];
      const result = await filterStoredEntriesByAudio(entries, new Map([["sys-001", -75]]), makeSession(sessionDir), DEFAULT_CONFIG);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("uses the stored RMS record when present, without touching disk", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      // No WAV on disk at all — must not be reached because the stored record covers it.
      const entries: TranscriptEntry[] = [
        { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hello" },
      ];
      const stored = new Map([["mic-001", -10]]);
      const result = await filterStoredEntriesByAudio(entries, stored, session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  // B11: a mic chunk relabeled "Speaker N" by mic-diarization/mic-echo parses
  // back from markdown as sys; without a sys-NNN.wav it was scored -Infinity
  // and its text dropped from the recovered transcript.
  await t.test("repairs a relabeled mic entry whose parsed sys WAV is absent (B11)", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = { ...makeSession(sessionDir), mode: "mic" as const };
      writeFileSync(join(sessionDir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.9));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "удалённый голос через микрофон", speaker: "Speaker 1" },
      ];
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, [
        { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "удалённый голос через микрофон", speaker: "Speaker 1" },
      ]);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  // The B11 repair must not fire in full mode: there a sys entry with a missing
  // sys WAV is a real capture failure, and reattributing it to mic would mask
  // it by silently relabeling remote speech as "Me".
  await t.test("does not reattribute a full-mode sys entry whose WAV is missing", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      writeFileSync(join(sessionDir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.9));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "настоящий системный звук", speaker: "Speaker 1" },
      ];
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, []);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("reattributes a full-mode Speaker N entry when speakers.json records it as mic", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      writeFileSync(join(sessionDir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.9));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "голос через микрофон", speaker: "Speaker 1" },
      ];
      const recoveredSources = new Map([["1\u0000Speaker 1", "mic" as const]]);
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG, recoveredSources);
      assert.deepStrictEqual(result, [
        { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "голос через микрофон", speaker: "Speaker 1" },
      ]);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("leaves a correctly-attributed sys entry alone when its WAV exists", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-filter-stored-"));
    try {
      const session = makeSession(sessionDir);
      writeFileSync(join(sessionDir, "sys-002.wav"), makeSineWav(440, 16000, 16000, 0.9));
      const entries: TranscriptEntry[] = [
        { source: "sys", chunkIndex: 2, timestamp: "14:30:15", text: "настоящий системный звук", speaker: "Speaker 1" },
      ];
      const result = await filterStoredEntriesByAudio(entries, new Map(), session, DEFAULT_CONFIG);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

test("runDiarizationStep", async (t) => {
  const makeSession = (sessionDir: string): Session => ({
    id: "test-session",
    title: "Test",
    mode: "full",
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 15,
    sessionDir,
    outputFile: join(sessionDir, "transcript.md"),
    capturePid: null,
    status: "finalizing",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: false,
    tags: [],
  });

  const entries: TranscriptEntry[] = [
    { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hello" },
    { source: "sys", chunkIndex: 1, timestamp: "14:30:00", text: "hi there" },
  ];

  const noop = () => {};

  await t.test("skips and fails open when AudioAnalysis binary is missing", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...DEFAULT_CONFIG, analysisBin: join(sessionDir, "nonexistent-binary") };
      const warnings: string[] = [];
      const { entries: result, speakersRecord } = await runDiarizationStep(session, config, entries, (m) => warnings.push(m), noop);

      assert.deepStrictEqual(result, entries);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /Diarization skipped/);
      assert.equal((speakersRecord.diarization as { ok: boolean }).ok, false);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips silently when diarization is disabled", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...DEFAULT_CONFIG, diarizationEnabled: false };
      const warnings: string[] = [];
      const { entries: result } = await runDiarizationStep(session, config, entries, (m) => warnings.push(m), noop);

      assert.deepStrictEqual(result, entries);
      assert.equal(warnings.length, 0);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips when there are no sys entries", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...DEFAULT_CONFIG };
      const micOnly: TranscriptEntry[] = [{ source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hello" }];
      const { entries: result } = await runDiarizationStep(session, config, micOnly, noop, noop);
      assert.deepStrictEqual(result, micOnly);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips when session mode is mic-only", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-diarize-"));
    try {
      const session = { ...makeSession(sessionDir), mode: "mic" as const };
      const config: Config = { ...DEFAULT_CONFIG };
      const { entries: result } = await runDiarizationStep(session, config, entries, noop, noop);
      assert.deepStrictEqual(result, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

test("runMicDiarizationStep", async (t) => {
  const makeSession = (sessionDir: string): Session => ({
    id: "test-session",
    title: "Test",
    mode: "full",
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 15,
    sessionDir,
    outputFile: join(sessionDir, "transcript.md"),
    capturePid: null,
    status: "finalizing",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: false,
    tags: [],
  });

  const entries: TranscriptEntry[] = [
    { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hello" },
  ];

  const noop = () => {};
  // Enable both gates that are off by default, so each test below exercises
  // exactly one remaining gate.
  const enabledConfig: Config = { ...DEFAULT_CONFIG, micDiarizationEnabled: true, speakerRegistryEnabled: true };

  await t.test("a single mic cluster only updates an existing self voiceprint", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    setSessionsDirForTest(sessionDir);
    try {
      const session = makeSession(sessionDir);
      const analysisBin = join(sessionDir, "AudioAnalysis");
      const speakerRegistryPath = join(sessionDir, "speakers-registry.json");
      const config = {
        ...enabledConfig, analysisBin, speakerRegistryPath,
        lowerProcessPriority: false, gateHeavyPasses: false,
      };
      const embedding = new Array<number>(256).fill(0.0625);
      const diarization = {
        segments: [{ start: 0, end: 1, speaker: "1" }],
        embeddings: { "1": embedding },
      };
      writeFileSync(analysisBin, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(diarization)}'\n`, { mode: 0o755 });
      writeFileSync(join(sessionDir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.9));

      const warnings: string[] = [];
      const first = await runMicDiarizationStep(session, config, entries, [], new Map(), {}, (msg) => warnings.push(msg), noop);
      assert.deepStrictEqual(first.entries, entries);
      assert.equal(existsSync(speakerRegistryPath), false);
      assert.match(warnings.join("\n"), /meet speakers enroll-self/);

      const registry = loadRegistry(speakerRegistryPath);
      const enrolled = registerSpeaker(embedding, "<enroll-self>", registry, "diarizer-manager", undefined, true);
      await saveRegistry(registry, speakerRegistryPath);
      await runMicDiarizationStep(session, config, entries, [], new Map(), {}, assert.fail, noop);
      const saved = loadRegistry(speakerRegistryPath);
      assert.deepStrictEqual(saved.speakers.map(({ id, isSelf, matchCount }) => ({ id, isSelf, matchCount })), [
        { id: enrolled.id, isSelf: true, matchCount: 1 },
      ]);
    } finally {
      setSessionsDirForTest(null);
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  // Unit vectors at a chosen cosine to the enrolled print (the uniform 1/16
  // vector): that much along the print, the rest along a basis vector made
  // orthogonal to it.
  const selfPrint = new Array<number>(256).fill(0.0625);
  const voiceAt = (cosine: number, axis: number): number[] => {
    const rest = Math.sqrt(1 - cosine * cosine) / Math.sqrt(255 / 256);
    return selfPrint.map((_, i) => cosine / 16 + (i === axis ? rest * (255 / 256) : -rest / 256));
  };
  const runWithSelf = async (
    segments: Array<{ start: number; end: number; speaker: string }>,
    embeddings: Record<string, number[]>,
    micEntries: TranscriptEntry[],
  ) => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    setSessionsDirForTest(sessionDir);
    try {
      const analysisBin = join(sessionDir, "AudioAnalysis");
      const speakerRegistryPath = join(sessionDir, "speakers-registry.json");
      const config = { ...enabledConfig, analysisBin, speakerRegistryPath, lowerProcessPriority: false, gateHeavyPasses: false };
      writeFileSync(analysisBin, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ segments, embeddings })}'\n`, { mode: 0o755 });
      writeFileSync(join(sessionDir, "mic-001.wav"), makeSineWav(440, 64000, 16000, 0.9));
      const registry = loadRegistry(speakerRegistryPath);
      registerSpeaker(selfPrint, "<enroll-self>", registry, "diarizer-manager", undefined, true);
      await saveRegistry(registry, speakerRegistryPath);

      const warnings: string[] = [];
      const speakersRecord: Record<string, unknown> = {};
      const result = await runMicDiarizationStep(makeSession(sessionDir), config, micEntries, [], new Map(), speakersRecord, (m) => warnings.push(m), noop);
      return { result, speakersRecord, warnings };
    } finally {
      setSessionsDirForTest(null);
      rmSync(sessionDir, { recursive: true, force: true });
    }
  };
  type DiarizerOutput = [segments: Array<{ start: number; end: number; speaker: string }>, embeddings: Record<string, number[]>];
  const twoVoices = (first: number[], second: number[]): DiarizerOutput => (
    [[{ start: 0, end: 2, speaker: "1" }, { start: 2, end: 4, speaker: "2" }], { "1": first, "2": second }]
  );
  const spanEntries: TranscriptEntry[] = [
    { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "first voice", chunkSpan: { fromMs: 0, toMs: 2000 } },
    { source: "mic", chunkIndex: 1, timestamp: "14:30:02", text: "second voice", chunkSpan: { fromMs: 2000, toMs: 4000 } },
  ];

  // Real-world signature (six meetings, 2026-11-16 → 2026-12-01): the sys tap
  // was dead, the user stayed silent, and every line of a multi-voice
  // conversation came out under "Me" with nothing recorded to explain it.
  await t.test("labels every voice as a speaker when none is the enrolled self voice", async () => {
    const { result, speakersRecord, warnings } = await runWithSelf(
      ...twoVoices(voiceAt(0.1, 0), voiceAt(0.1, 1)),
      spanEntries,
    );
    assert.deepStrictEqual(result.entries.map(({ speaker }) => speaker), ["Speaker 1", "Speaker 2"]);
    assert.deepStrictEqual(result.micDiarSegments.map(({ speaker }) => speaker), ["Speaker 1", "Speaker 2"]);
    assert.deepStrictEqual(speakersRecord.diarization, { ok: true, speakerCount: 2 });
    assert.match(warnings.join("\n"), /2 voices but none matched the enrolled self voice: 2 clearly unlike it labelled as speakers, 0 kept as "Me"/);
    assert.deepStrictEqual(speakersRecord.micDiarization, {
      outcome: "split",
      selfThreshold: 0.75,
      farBelow: 0.5,
      clusters: [
        { id: "1", seconds: 2, selfScore: 0.1, label: "Speaker 1" },
        { id: "2", seconds: 2, selfScore: 0.1, label: "Speaker 2" },
      ],
    } satisfies MicDiarizationRecord);
  });

  await t.test("labels a lone voice clearly unlike the enrolled one as a speaker", async () => {
    const narrator: TranscriptEntry[] = [{ source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "narrator", chunkSpan: { fromMs: 0, toMs: 4000 } }];
    const { result, speakersRecord, warnings } = await runWithSelf([{ start: 0, end: 4, speaker: "1" }], { "1": voiceAt(0.1, 0) }, narrator);
    assert.deepStrictEqual(result.entries.map(({ speaker }) => speaker), ["Speaker 1"]);
    assert.deepStrictEqual(speakersRecord.diarization, { ok: true, speakerCount: 1 });
    assert.match(warnings.join("\n"), /1 voice but none matched the enrolled self voice: 1 clearly unlike it labelled as speakers, 0 kept as "Me"/);
    assert.deepStrictEqual((speakersRecord.micDiarization as MicDiarizationRecord).clusters, [
      { id: "1", seconds: 4, selfScore: 0.1, label: "Speaker 1" },
    ]);
  });

  // The band under the threshold keeps "Me": audio degraded enough to pull the
  // user's own cosine under speakerMatchThreshold must not turn them into "Speaker N".
  await t.test("keeps a voice close to the enrolled one as Me while the others become speakers", async () => {
    const { result, speakersRecord, warnings } = await runWithSelf(
      ...twoVoices(voiceAt(0.1, 0), voiceAt(0.6, 1)),
      spanEntries,
    );
    assert.deepStrictEqual(result.entries.map(({ speaker }) => speaker), ["Speaker 1", "Me"]);
    assert.match(warnings.join("\n"), /1 clearly unlike it labelled as speakers, 1 kept as "Me"/);
    assert.deepStrictEqual((speakersRecord.micDiarization as MicDiarizationRecord).clusters.map(({ selfScore, label }) => [selfScore, label]), [[0.1, "Speaker 1"], [0.6, "Me"]]);
  });

  await t.test("keeps everything as Me when no voice is clearly unlike the enrolled one", async () => {
    const { result, speakersRecord, warnings } = await runWithSelf(
      ...twoVoices(voiceAt(0.6, 0), voiceAt(0.65, 1)),
      spanEntries,
    );
    assert.deepStrictEqual(result.entries, spanEntries);
    assert.match(warnings.join("\n"), /keeping all mic entries as "Me"/);
    assert.equal((speakersRecord.micDiarization as MicDiarizationRecord).outcome, "me");
  });

  await t.test("records no-speech when the diarizer finds nothing on the mic", async () => {
    const { result, speakersRecord } = await runWithSelf([], {}, spanEntries);
    assert.deepStrictEqual(result.entries, spanEntries);
    assert.deepStrictEqual(speakersRecord.micDiarization, { outcome: "no-speech", selfThreshold: 0.75, farBelow: 0.5, clusters: [] });
  });

  // Unchanged: once a cluster clears the threshold, every other cluster is
  // another speaker — the user is already accounted for.
  await t.test("a near voice still becomes a speaker once another voice matched the self print", async () => {
    const { result, speakersRecord } = await runWithSelf(
      ...twoVoices(voiceAt(0.9, 3), voiceAt(0.6, 1)),
      spanEntries,
    );
    assert.deepStrictEqual(result.entries.map(({ speaker }) => speaker), ["Me", "Speaker 1"]);
    assert.equal((speakersRecord.micDiarization as MicDiarizationRecord).outcome, "split");
  });

  await t.test("skips when micDiarizationEnabled is off (the default)", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...DEFAULT_CONFIG, speakerRegistryEnabled: true };
      const result = await runMicDiarizationStep(session, config, entries, [], new Map(), {}, noop, noop);
      assert.deepStrictEqual(result.entries, entries);
      assert.deepStrictEqual(result.micDiarSegments, []);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips when speakerRegistryEnabled is off", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...DEFAULT_CONFIG, micDiarizationEnabled: true };
      const result = await runMicDiarizationStep(session, config, entries, [], new Map(), {}, noop, noop);
      assert.deepStrictEqual(result.entries, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  // The old hard gate (sysSegmentCount > 0 -> skip) is gone: sys speakers and
  // mic diarization now merge via mergeMicClustersWithSys. Without mic wav
  // files the step still fails open — just at the file-count gate instead.
  await t.test("no longer early-skips when sys found speakers; fails open on empty session dir", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const sysSegments: DiarSegment[] = [{ start: 0, end: 30, speaker: "Speaker 1" }];
      const sysCentroids = new Map([["Speaker 1", new Array(256).fill(0.01)]]);
      const result = await runMicDiarizationStep(session, enabledConfig, entries, sysSegments, sysCentroids, {}, noop, noop);
      assert.deepStrictEqual(result.entries, entries);
      assert.deepStrictEqual(result.micDiarSegments, []);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips and fails open when AudioAnalysis binary is missing", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    try {
      const session = makeSession(sessionDir);
      const config: Config = { ...enabledConfig, analysisBin: join(sessionDir, "nonexistent-binary") };
      const result = await runMicDiarizationStep(session, config, entries, [], new Map(), {}, noop, noop);
      assert.deepStrictEqual(result.entries, entries);
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  await t.test("skips when there are no mic wav files in the session dir", async () => {
    const sessionDir = mkdtempSync(join(tmpdir(), "meet-test-mic-diarize-"));
    try {
      const session = makeSession(sessionDir);
      // enabledConfig.analysisBin ("") resolves via resolveAnalysisBin's default
      // lookup, which may or may not exist on this machine — the mic-file-count
      // gate must be reached (and fire) regardless, since no mic-*.wav exists.
      const result = await runMicDiarizationStep(session, enabledConfig, entries, [], new Map(), {}, noop, noop);
      assert.deepStrictEqual(result.entries, entries);
      assert.deepStrictEqual(result.labelOverrides, new Map());
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

test("warnSysChannelDead", async (t) => {
  const makeSession = (mode: "full" | "mic"): Session => ({
    id: "test-session",
    title: "Test",
    mode,
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 30,
    sessionDir: "/tmp/meet-test-sys-dead",
    outputFile: "/tmp/meet-test-sys-dead/transcript.md",
    capturePid: null,
    status: "stopped",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: true,
    tags: [],
  });
  const sysChunks = (count: number, rmsDb = -30): EntryRecord[] => Array.from({ length: count }, (_, i) => (
    { source: "sys", index: i + 1, timestamp: "14:30:00", text: "", rmsDb }
  ));
  const micEntry: TranscriptEntry = { source: "mic", chunkIndex: 1, timestamp: "14:30:00", text: "hello" };
  const noop = () => {};

  await t.test("returns the transcript notice, warns with the same text and records sysHealth", () => {
    const warnings: string[] = [];
    const speakersRecord: Record<string, unknown> = {};
    const notice = warnSysChannelDead(makeSession("full"), DEFAULT_CONFIG, [micEntry], sysChunks(30), speakersRecord, (m) => warnings.push(m));

    assert.match(notice ?? "", /^System audio channel was empty: 30 chunks captured, 30 audible, but only 0 produced text\. /);
    assert.match(notice ?? "", /may be labelled "Me" or be missing\.$/);
    assert.deepStrictEqual(warnings, [notice]);
    assert.deepStrictEqual(speakersRecord.sysHealth, {
      chunks: 30,
      audible: 30,
      textEntries: 0,
      note: "sys channel captured audio but produced almost no text — likely a non-default output device",
    });
  });

  await t.test("stays silent for a healthy channel, a mic-only session, a short or an inaudible capture", () => {
    const speakersRecord: Record<string, unknown> = {};
    const sysText: TranscriptEntry[] = [1, 2, 3].map((i) => ({ source: "sys", chunkIndex: i, timestamp: "14:30:00", text: "remote speech" }));

    assert.equal(warnSysChannelDead(makeSession("full"), DEFAULT_CONFIG, [micEntry, ...sysText], sysChunks(30), speakersRecord, noop), null);
    assert.equal(warnSysChannelDead(makeSession("mic"), DEFAULT_CONFIG, [micEntry], sysChunks(30), speakersRecord, noop), null);
    assert.equal(warnSysChannelDead(makeSession("full"), DEFAULT_CONFIG, [micEntry], sysChunks(9), speakersRecord, noop), null);
    assert.equal(warnSysChannelDead(makeSession("full"), DEFAULT_CONFIG, [micEntry], sysChunks(30, -90), speakersRecord, noop), null);
    assert.equal("sysHealth" in speakersRecord, false);
  });
});

// The warning used to live only in the finalize log: someone opening an
// all-"Me" transcript later had no way to learn why. It now opens the file.
test("finalize puts the empty-system-channel notice at the top of the transcript", async () => {
  const savedHome = process.env.HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "meet-finalize-home-"));
  process.env.HOME = tempHome;
  const dir = mkdtempSync(join(tmpdir(), "meet-finalize-sysdead-"));
  const meetingDir = mkdtempSync(join(tmpdir(), "meet-finalize-meeting-"));
  try {
    mkdirSync(join(tempHome, ".meet"));
    writeFileSync(join(tempHome, ".meet", "config.json"), JSON.stringify({
      finalRetranscribe: false, diarizationEnabled: false, parakeetComparePass: false,
      gateHeavyPasses: false, lowerProcessPriority: false, sysChannelNotify: false,
    }));
    const records: EntryRecord[] = [
      ...Array.from({ length: 12 }, (_, i): EntryRecord => ({ source: "sys", index: i + 1, timestamp: "14:30:00", text: "", rmsDb: -30 })),
      { source: "mic", index: 1, timestamp: "14:30:00", text: "speech that only reached the mic", rmsDb: -30 },
    ];
    for (const { source, index } of records) {
      writeFileSync(join(dir, `${source}-${String(index).padStart(3, "0")}.wav`), makeSineWav(440, 16000, 16000, 0.9));
    }
    await writeAtomic(join(dir, "entries.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const session: Session = {
      id: "test-sys-dead",
      title: "Sys Dead",
      mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z",
      chunkDurationSeconds: 30,
      sessionDir: dir,
      outputFile: join(meetingDir, "transcript.md"),
      capturePid: null,
      status: "stopped",
      processedChunks: records.map(({ source, index }) => ({ source, index, wav: `${source}-${String(index).padStart(3, "0")}.wav`, status: "done" })),
      lastError: null,
      autoStopReason: null,
      latestProcessedOffsetSeconds: 0,
      lastMeaningfulTextAtOffsetSeconds: null,
      hasMeaningfulText: true,
      tags: [],
    };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session, null, 2));

    const result = await finalizeSession(dir, { foreground: true, pauseForActiveRecording: false });

    assert.ok(
      result.warnings.some((w) => w.startsWith("System audio channel was empty")),
      `expected the empty-channel warning, got: ${JSON.stringify(result.warnings)}`,
    );
    const transcript = readFileSync(join(meetingDir, "transcript.md"), "utf-8");
    const lines = transcript.split("\n");
    assert.ok(lines[0].startsWith("# Sys Dead — "), `expected the title first, got: ${JSON.stringify(lines[0])}`);
    assert.ok(
      lines[2].startsWith("> ⚠ System audio channel was empty: 12 chunks captured, 12 audible, but only 0 produced text. "),
      `the notice should sit right under the title, got: ${JSON.stringify(lines.slice(0, 4))}`,
    );
    assert.match(transcript, /\n\n\*\*\[\d{2}:\d{2}:\d{2}\] Me:\*\* speech that only reached the mic\n/);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(meetingDir, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("dropSplitMicEcho", async (t) => {
  const session = { startedAt: "2026-05-13T14:30:00.000Z", chunkDurationSeconds: 30 };
  const timing: CaptureTiming = new Map(); // no anchors: the nominal chunk clock
  const sysLine: TranscriptEntry = {
    source: "sys", chunkIndex: 1, timestamp: "14:30:03", speaker: "Speaker 1",
    text: "Это надолго и надёжно. Может быть навсегда. Сейчас придёт доктор. Уходи отсюда, Артан.",
    chunkSpan: { fromMs: 3000, toMs: 12000 },
  };
  const bleedCopy: TranscriptEntry = {
    source: "mic", chunkIndex: 1, timestamp: "14:30:07", speaker: "Speaker 1",
    text: "Сейчас придёт доктор. Уходи отсюда, Артан.", chunkSpan: { fromMs: 7000, toMs: 11000 },
  };

  await t.test("drops a short relabelled copy, which the final pass keeps as a possible reply", () => {
    assert.deepStrictEqual(dropSplitMicEcho([sysLine, bleedCopy], session, timing, 0.75), { entries: [sysLine], dropped: 1 });
  });

  await t.test("drops a long relabelled copy on coverage, as the final pass would", () => {
    const longCopy = { ...bleedCopy, text: "Это надолго и надёжно. Может быть навсегда. Сейчас придёт доктор.", chunkSpan: { fromMs: 3000, toMs: 10000 } };
    assert.deepStrictEqual(dropSplitMicEcho([sysLine, longCopy], session, timing, 0.75), { entries: [sysLine], dropped: 1 });
  });

  await t.test("keeps the same words under Me: that is the user answering", () => {
    const entries = [sysLine, { ...bleedCopy, speaker: "Me" }];
    assert.deepStrictEqual(dropSplitMicEcho(entries, session, timing, 0.75), { entries, dropped: 0 });
  });

  await t.test("keeps a relabelled entry that says something the system channel did not", () => {
    const entries = [sysLine, { ...bleedCopy, text: "Спрошу у Наташи насчёт дедлайна" }];
    assert.deepStrictEqual(dropSplitMicEcho(entries, session, timing, 0.75), { entries, dropped: 0 });
  });

  await t.test("keeps entries the split could not place and copies it cannot time", () => {
    const unknown = { ...bleedCopy, speaker: "Unknown" };
    const unlabeled: TranscriptEntry = { source: "mic", chunkIndex: 1, timestamp: "14:30:07", text: bleedCopy.text };
    const untimed: TranscriptEntry = { ...bleedCopy, chunkSpan: undefined };
    const entries = [sysLine, unknown, unlabeled, untimed];
    assert.deepStrictEqual(dropSplitMicEcho(entries, session, timing, 0.75), { entries, dropped: 0 });
  });

  await t.test("compares on the capture clock: the same words far apart in time are not echo", () => {
    const entries = [sysLine, { ...bleedCopy, chunkSpan: { fromMs: 25_000, toMs: 29_000 } }];
    assert.deepStrictEqual(dropSplitMicEcho(entries, session, timing, 0.75), { entries, dropped: 0 });
  });
});

// Regression (2026-12-25_21-30): the user stayed silent, the mic split
// relabelled a short bleed copy to the system speaker, attribution is skipped
// after a split, and the copy stayed as a second "Speaker 1" line repeating
// what the first one ended with.
test("finalize drops a relabelled short mic copy that echoes the system channel", async () => {
  const savedHome = process.env.HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "meet-finalize-home-"));
  process.env.HOME = tempHome;
  try {
    const dir = join(tempHome, "session");
    const meetingDir = join(tempHome, "meeting");
    mkdirSync(dir);
    mkdirSync(meetingDir);
    mkdirSync(join(tempHome, ".meet"));
    const finalModelPath = join(tempHome, "model.bin");
    writeFileSync(finalModelPath, "");
    const whisperBin = join(tempHome, "whisper");
    const sysText = "Это надолго и надёжно. Может быть навсегда. Сейчас придёт доктор. Уходи отсюда, Артан.";
    const micText = "Сейчас придёт доктор. Уходи отсюда, Артан.";
    writeFileSync(whisperBin, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-of" ]; then
    case "$2" in
      */mic-001) echo '{"transcription":[{"text":"${micText}","offsets":{"from":7000,"to":11000}}]}' > "$2.json" ;;
      */sys-001) echo '{"transcription":[{"text":"${sysText}","offsets":{"from":3000,"to":12000}}]}' > "$2.json" ;;
      *) echo '{"transcription":[]}' > "$2.json" ;;
    esac
    exit
  fi
  shift
done
`, { mode: 0o755 });
    // The narrator's voiceprint on both channels; the enrolled user is far from it.
    const narrator = new Array<number>(256).fill(1 / 16);
    const enrolled = new Array<number>(256).fill(0);
    enrolled[0] = 1;
    const analysisBin = join(tempHome, "AudioAnalysis");
    const diarize = (segments: Array<{ start: number; end: number; speaker: string }>) => (
      `#!/bin/sh\ncase "$3" in\n  *sys-concat.wav) printf '%s\\n' '${JSON.stringify({ segments, embeddings: { "1": narrator } })}' ;;\n  *) printf '%s\\n' '${JSON.stringify({ segments: [{ start: 7, end: 11, speaker: "1" }], embeddings: { "1": narrator } })}' ;;\nesac\n`
    );
    writeFileSync(analysisBin, diarize([{ start: 3, end: 12, speaker: "1" }]), { mode: 0o755 });
    const speakerRegistryPath = join(tempHome, "registry.json");
    writeFileSync(speakerRegistryPath, JSON.stringify({
      version: 1,
      speakers: [{ id: "self", name: null, embedding: enrolled, backend: "diarizer-manager", createdAt: "x", sourceMeetingId: "m0", matchCount: 0, isSelf: true }],
    }));
    writeFileSync(join(tempHome, ".meet", "config.json"), JSON.stringify({
      whisperBin, finalModelPath, analysisBin, speakerRegistryPath,
      finalRetranscribe: true, silenceGate: false, normalizeForWhisper: false,
      gateHeavyPasses: false, lowerProcessPriority: false, keepLiveTranscript: false,
      diarizationEnabled: true, micDiarizationEnabled: true, speakerRegistryEnabled: true,
      parakeetComparePass: false, sysChannelNotify: false,
    }));

    const wav = makeSineWav(440, 320000, 16000, 0.5);
    writeFileSync(join(dir, "mic-001.wav"), wav);
    writeFileSync(join(dir, "sys-001.wav"), wav);
    const records: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "14:30:00", text: micText, rmsDb: -30 },
      { source: "sys", index: 1, timestamp: "14:30:00", text: sysText, rmsDb: -30 },
    ];
    await writeAtomic(join(dir, "entries.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const session: Session = {
      id: "test-split-echo", title: "Split Echo", mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z", chunkDurationSeconds: 30,
      sessionDir: dir, outputFile: join(meetingDir, "transcript.md"), capturePid: null, status: "stopped",
      processedChunks: [
        { source: "mic", index: 1, wav: "mic-001.wav", status: "done" },
        { source: "sys", index: 1, wav: "sys-001.wav", status: "done" },
      ],
      lastError: null, autoStopReason: null, latestProcessedOffsetSeconds: 0,
      lastMeaningfulTextAtOffsetSeconds: null, hasMeaningfulText: true, tags: [],
    };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session, null, 2));
    setSessionsDirForTest(dir);

    const result = await finalizeSession(dir, { foreground: true, pauseForActiveRecording: false });

    assert.deepStrictEqual(
      result.entries.map(({ source, speaker, text }) => [source, speaker, text]),
      [["sys", "Speaker 1", sysText]],
      `the bleed copy must not survive as a second line; warnings: ${JSON.stringify(result.warnings)}`,
    );
    const speakersRecord = JSON.parse(readFileSync(join(meetingDir, "speakers.json"), "utf-8")) as { micDiarization: MicDiarizationRecord };
    assert.equal(speakersRecord.micDiarization.outcome, "split");
    assert.equal(speakersRecord.micDiarization.echoDropped, 1);
    const transcript = readFileSync(join(meetingDir, "transcript.md"), "utf-8");
    assert.equal(transcript.split("\n").filter((line) => line.startsWith("**[")).length, 1);
  } finally {
    setSessionsDirForTest(null);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("appendPostFinalizeNote", async (t) => {
  const makeSession = (sessionDir: string): Session => ({
    id: "test-session",
    title: "Test",
    mode: "full",
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 15,
    sessionDir,
    outputFile: join(sessionDir, "transcript.md"),
    capturePid: null,
    status: "done",
    processedChunks: [],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: false,
    tags: [],
  });

  await t.test("does NOT create summary.md when absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meet-finalize-sum-"));
    try {
      const session = makeSession(dir);
      await appendPostFinalizeNote(session);
      assert.equal(existsSync(join(dir, "summary.md")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("appends the post-finalize note when summary.md exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meet-finalize-sum-"));
    try {
      const session = makeSession(dir);
      writeFileSync(join(dir, "summary.md"), "# Draft\n\ncontent\n", "utf-8");
      await appendPostFinalizeNote(session);
      const after = readFileSync(join(dir, "summary.md"), "utf-8");
      assert.match(after, /Note \(post-finalize\):/);
      assert.match(after, /Speaker N labels/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("is idempotent on re-finalize", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meet-finalize-sum-"));
    try {
      const session = makeSession(dir);
      writeFileSync(join(dir, "summary.md"), "# Draft\n", "utf-8");
      await appendPostFinalizeNote(session);
      await appendPostFinalizeNote(session);
      const after = readFileSync(join(dir, "summary.md"), "utf-8");
      const matches = after.match(/Note \(post-finalize\):/g) ?? [];
      assert.equal(matches.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("applyLabelOverridesToTalkTime", async (t) => {
  const base: TalkTimeStats = {
    totalSeconds: 120,
    speakers: [
      { label: "Me", seconds: 30, percent: 25 },
      { label: "Speaker 1", seconds: 60, percent: 50 },
      { label: "Speaker 2", seconds: 30, percent: 25 },
    ],
  };

  await t.test("no-op when overrides map is empty (returns same stats)", () => {
    const out = applyLabelOverridesToTalkTime(base, new Map());
    assert.equal(out, base);
  });

  await t.test("rewrites matched labels and leaves the rest untouched", () => {
    // Reproduces the desync fixed in this PR: the body shows "Женя" (entry label
    // overridden by the registry), but computeTalkTime reads canonical "Speaker 1"
    // off the segments. The footer must mirror the body.
    const out = applyLabelOverridesToTalkTime(
      base,
      new Map([["Speaker 1", "Женя"]]),
    );
    assert.deepEqual(
      out.speakers.map((s) => s.label),
      ["Me", "Женя", "Speaker 2"],
    );
    // Numeric columns unchanged.
    assert.equal(out.speakers[1].seconds, 60);
    assert.equal(out.speakers[1].percent, 50);
    assert.equal(out.totalSeconds, 120);
  });

  await t.test("does not mutate the input stats", () => {
    const overrides = new Map([["Speaker 1", "Женя"]]);
    applyLabelOverridesToTalkTime(base, overrides);
    assert.equal(base.speakers[1].label, "Speaker 1");
  });
});

// P2-2 (SPEC_SAFETY_NET_2026-10-31 §4.2): a chunk WAV whose contents cannot
// be read is unrecovered — never evidence of silence. Pre-fix the analyzer
// fabricated -Infinity, the final pass recorded a "successful silence
// verdict", the unrecovered check re-read the same broken analyzer and
// finalize deleted the session directory with the only recovery artifacts.
test("finalize keeps quiet live text and audio for retry without restoring echo or filtered noise", async () => {
  const savedHome = process.env.HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "meet-finalize-empty-"));
  process.env.HOME = tempHome;
  try {
    const dir = join(tempHome, "session");
    mkdirSync(dir);
    mkdirSync(join(tempHome, ".meet"));
    const outputFile = join(tempHome, "transcript.md");
    const finalModelPath = join(tempHome, "model.bin");
    const whisperBin = join(tempHome, "whisper");
    writeFileSync(finalModelPath, "");
    writeFileSync(whisperBin, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-of" ]; then
    case "$2" in
      */sys-001)
        if [ -f "$2.empty" ]; then
          echo '{"transcription":[]}' > "$2.json"
        else
          echo '{"transcription":[{"text":"common remote phrase","offsets":{"from":650,"to":800}},{"text":"another remote phrase","offsets":{"from":810,"to":950}}]}' > "$2.json"
        fi ;;
      */mic-001)
        if [ -f "$2.fail" ]; then exit 1; fi
        echo '{"transcription":[]}' > "$2.json" ;;
      */mic-002)
        if [ -f "$2.fail" ]; then exit 1; fi
        echo '{"transcription":[]}' > "$2.json" ;;
      */mic-003) echo '{"transcription":[{"text":"[music]"}]}' > "$2.json" ;;
      */mic-004)
        if [ -f "$2.fail" ]; then exit 1; fi
        echo '{"transcription":[{"text":"[music]"}]}' > "$2.json" ;;
      *) echo '{"transcription":[]}' > "$2.json" ;;
    esac
    exit
  fi
  shift
done
`, { mode: 0o755 });
    writeFileSync(join(tempHome, ".meet", "config.json"), JSON.stringify({
      whisperBin, finalModelPath, finalRetranscribe: true, silenceGate: false,
      normalizeForWhisper: false, gateHeavyPasses: false, lowerProcessPriority: false,
      diarizationEnabled: false, parakeetComparePass: false, keepLiveTranscript: true,
    }));

    const records: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "14:30:00", text: "common remote phrase", rmsDb: -60 },
      { source: "mic", index: 2, timestamp: "14:30:30", text: "quiet live phrase", rmsDb: -60 },
      { source: "mic", index: 3, timestamp: "14:31:00", text: "live hallucination", rmsDb: -60 },
    ];
    const chunks = [
      ...records.map(({ source, index }) => ({ source, index, status: "done" as const })),
      { source: "mic" as const, index: 4, status: "done" as const },
      { source: "sys" as const, index: 1, status: "done" as const },
    ].map((chunk) => ({ ...chunk, wav: `${chunk.source}-00${chunk.index}.wav` }));
    for (const chunk of chunks) {
      writeFileSync(join(dir, chunk.wav), makeSineWav(440, 16000, 16000, 0.001));
    }
    for (const wav of ["mic-001", "mic-004"]) writeFileSync(join(dir, `${wav}.fail`), "");
    writeFileSync(join(dir, "entries.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const session: Session = {
      id: "test-empty-pass", title: "Empty pass", mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z", chunkDurationSeconds: 30,
      sessionDir: dir, outputFile, capturePid: null, status: "stopped",
      processedChunks: chunks, lastError: null, autoStopReason: null,
      latestProcessedOffsetSeconds: 0, lastMeaningfulTextAtOffsetSeconds: null,
      hasMeaningfulText: true, tags: [],
    };
    const startedAt = Date.parse(session.startedAt);
    writeFileSync(join(dir, "sys-001.wav.timing.json"), JSON.stringify([
      { sampleOffset: 0, unixMs: startedAt + 4000 },
      { sampleOffset: 8000, unixMs: startedAt + 43000 },
    ]));
    writeFileSync(join(dir, "mic-002.wav.timing.json"), JSON.stringify([
      { sampleOffset: 0, unixMs: startedAt + 120000 },
    ]));
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session));

    const originalDraft = "# Original live draft\n";
    writeFileSync(outputFile, originalDraft);
    const options = { foreground: true, pauseForActiveRecording: false };
    const first = await finalizeSession(dir, options);
    // The two sys segments sit 10 ms apart: one utterance, one line.
    assert.deepStrictEqual(first.entries.map(({ source, text }) => [source, text]), [
      ["sys", "common remote phrase another remote phrase"],
      ["mic", "quiet live phrase"],
    ]);
    assert.deepStrictEqual(first.entries.map(({ timestamp }) => timestamp), [
      formatRecordingTimestamp(startedAt + 43150),
      formatRecordingTimestamp(startedAt + 120000),
    ]);
    assert.match(first.session.lastError ?? "", /unrecovered audio in chunks: mic-004/);
    assert.match(first.session.lastError ?? "", /kept live text for chunks: mic-002/);
    assert.ok(existsSync(join(dir, "mic-002.wav")));
    assert.ok(existsSync(join(dir, "mic-004.wav")));

    for (const wav of ["mic-001", "mic-004"]) rmSync(join(dir, `${wav}.fail`));
    writeFileSync(join(dir, "mic-001.wav"), "corrupt WAV");
    writeFileSync(join(dir, "sys-001.empty"), "");
    writeFileSync(join(dir, "mic-002.fail"), "");
    const preserved = await finalizeSession(dir, options);
    assert.deepStrictEqual(preserved.entries, first.entries);
    assert.match(preserved.session.lastError ?? "", /empty final transcription, kept live text for chunks: sys-001/);
    assert.match(preserved.session.lastError ?? "", /final transcription failed, kept live text for chunks: mic-002/);
    assert.doesNotMatch(preserved.session.lastError ?? "", /mic-001/);

    rmSync(join(dir, "entries.jsonl"));
    rmSync(join(dir, "sys-001.empty"));
    const finalizeCli = () => spawnSync(process.execPath, [join(import.meta.dirname, "main.js"), "finalize", dir], {
      encoding: "utf-8", timeout: 20_000,
    });
    const failedWithFallback = finalizeCli();
    assert.ifError(failedWithFallback.error);
    assert.equal(failedWithFallback.status, 1, failedWithFallback.stdout + failedWithFallback.stderr);
    assert.match(failedWithFallback.stdout, /Retry needed:/);
    assert.match(await readFile(outputFile, "utf-8"), /quiet live phrase/);
    const saved: Session = JSON.parse(await readFile(join(dir, "session.json"), "utf-8"));
    assert.equal(saved.status, "error");
    assert.equal(saved.lastError, "final transcription failed, kept live text for chunks: mic-002");
    assert.ok(existsSync(join(dir, "mic-002.wav")));

    const interrupted = await finalizeSession(dir, {
      ...options,
      onProgress(message) {
        if (message.startsWith("Final pass: ")) throw new Error("test interruption after a chunk");
      },
    });
    assert.deepStrictEqual(interrupted.entries, first.entries);
    assert.equal(interrupted.session.status, "error");
    assert.equal(interrupted.session.lastError, "final pass interrupted: test interruption after a chunk");
    assert.ok(existsSync(join(dir, "mic-002.wav")));

    writeFileSync(join(dir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.001));
    writeFileSync(whisperBin, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-of" ]; then
    case "$2" in
      */sys-001) echo '{"transcription":[{"text":"common remote phrase","offsets":{"from":650,"to":950}}]}' > "$2.json" ;;
      */mic-001) echo '{"transcription":[{"text":"distinct speech from new decode","offsets":{"from":650,"to":950}}]}' > "$2.json" ;;
      */mic-003) echo '{"transcription":[{"text":"[music]"}]}' > "$2.json" ;;
      *) echo '{"transcription":[{"text":"recovered final text"}]}' > "$2.json" ;;
    esac
    exit
  fi
  shift
done
`);
    const retry = finalizeCli();
    assert.ifError(retry.error);
    assert.equal(retry.status, 0, retry.stdout + retry.stderr);
    assert.match(retry.stdout, /Done:/);
    assert.match(await readFile(outputFile, "utf-8"), /recovered final text/);
    assert.match(await readFile(outputFile, "utf-8"), /distinct speech from new decode/);
    assert.equal(await readFile(join(tempHome, "transcript.live.md"), "utf-8"), originalDraft);
    assert.equal(existsSync(dir), false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test("finalize preserves the session when a chunk WAV is unreadable", async () => {
  // finalizeSession resolves ~/.meet via homedir() — point HOME at a temp dir
  // so the config (absent → DEFAULT_CONFIG), the model paths and the locks
  // all live in a sandbox.
  const savedHome = process.env.HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "meet-finalize-home-"));
  process.env.HOME = tempHome;
  const dir = mkdtempSync(join(tmpdir(), "meet-finalize-unreadable-"));
  try {
    // A directory where the chunk file should be: readdir lists it, readFile fails.
    mkdirSync(join(dir, "mic-001.wav"));
    const session: Session = {
      id: "test-unreadable",
      title: "Unreadable",
      mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z",
      chunkDurationSeconds: 30,
      sessionDir: dir,
      outputFile: join(dir, "transcript.md"),
      capturePid: null,
      status: "stopped",
      processedChunks: [{ source: "mic", index: 1, wav: "mic-001.wav", status: "failed" }],
      lastError: null,
      autoStopReason: null,
      latestProcessedOffsetSeconds: 0,
      lastMeaningfulTextAtOffsetSeconds: null,
      hasMeaningfulText: true,
      tags: [],
    };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session, null, 2));

    const result = await finalizeSession(dir, { foreground: true, pauseForActiveRecording: false });

    assert.ok(existsSync(dir), "session dir must be preserved");
    const persisted = JSON.parse(await readFile(join(dir, "session.json"), "utf-8")) as Session;
    assert.strictEqual(persisted.status, "error");
    assert.ok(String(persisted.lastError).includes("mic-001"), `lastError should name the chunk: ${persisted.lastError}`);
    assert.ok(result.warnings.some((w) => w.includes("Preserving")), `expected a preserve warning, got: ${JSON.stringify(result.warnings)}`);
  } finally {
    process.env.HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});

// P2-4 (SPEC_SAFETY_NET_2026-10-31 §4.4): the all-dropped echo attribution
// case. deriveMicSegmented is the exact formula finalize uses for micSegmented;
// the computeTalkTime twins pin the talk-time consequence.
test("deriveMicSegmented counts attributed-but-all-dropped as segmented", () => {
  assert.equal(deriveMicSegmented(0, 0, 0), false);
  assert.equal(deriveMicSegmented(2, 0, 0), true);
  assert.equal(deriveMicSegmented(0, 2, 0), true);
  // The regression case: micSegments empty (every match dropped) but the step
  // still voice-matched chunks — the mic fallback must not fire.
  assert.equal(deriveMicSegmented(0, 0, 3), true);
});

test("all-dropped attribution does not double-count Me talk time", () => {
  // The review's 600s listen-only reproduction: 20 chunks × 30s on both
  // channels, every mic chunk voice-matched and dropped as sys-covered echo.
  const records: EntryRecord[] = [
    ...Array.from({ length: 20 }, (_, i) => ({ source: "mic" as const, index: i + 1, timestamp: "14:30:00", text: "", rmsDb: -30 })),
    ...Array.from({ length: 20 }, (_, i) => ({ source: "sys" as const, index: i + 1, timestamp: "14:30:00", text: "", rmsDb: -30 })),
  ];
  const sysSegments = [{ start: 0, end: 600, speaker: "Speaker 1" }];

  // Pre-fix shape: micSegmented false (micSegments empty) → chunk-count
  // fallback re-counts the loud mic records → Me 600 + Speaker 1 600 = 1200s.
  const preFix = computeTalkTime({
    entryRecords: records,
    textChunkKeys: new Set(["sys-001"]),
    chunkDurationSeconds: 30,
    micRmsThresholdDb: -60,
    sysRmsThresholdDb: -60,
    diarSegments: sysSegments,
    micSegmented: false,
    droppedEchoKeys: new Set(),
  });
  assert.equal(preFix.totalSeconds, 1200);

  // Post-fix: finalize derives micSegmented=true from attributedKeys despite
  // the empty micSegments → no fabricated "Me" row, total equals sys total.
  const postFix = computeTalkTime({
    entryRecords: records,
    textChunkKeys: new Set(["sys-001"]),
    chunkDurationSeconds: 30,
    micRmsThresholdDb: -60,
    sysRmsThresholdDb: -60,
    diarSegments: sysSegments,
    micSegmented: deriveMicSegmented(0, 0, 20),
    droppedEchoKeys: new Set(),
  });
  assert.equal(postFix.totalSeconds, 600);
  assert.ok(!postFix.speakers.some((s) => s.label === "Me"), `no Me row expected, got: ${JSON.stringify(postFix.speakers)}`);
  assert.deepEqual(postFix.speakers.map((s) => s.label), ["Speaker 1"]);
});

// P3 row 6 (SPEC_SAFETY_NET_2026-10-31 §7): JSONL records whose chunk never
// made it into processedChunks (crash between the entries.jsonl append and
// the session.json write) previously dropped the chunk's text entirely.
test("entriesFromSession surfaces JSONL-only chunks (P3 row 6)", () => {
  const session: Session = {
    id: "test-jsonl-only",
    title: "JSONL-only",
    mode: "full",
    startedAt: "2026-05-13T14:30:00.000Z",
    chunkDurationSeconds: 30,
    sessionDir: "/tmp/unused",
    outputFile: "/tmp/unused/transcript.md",
    capturePid: null,
    status: "stopped",
    processedChunks: [{ source: "mic", index: 1, wav: "mic-001.wav", status: "done" }],
    lastError: null,
    autoStopReason: null,
    latestProcessedOffsetSeconds: 0,
    lastMeaningfulTextAtOffsetSeconds: null,
    hasMeaningfulText: true,
    tags: [],
  };
  const results = new Map([
    ["mic-001", "processed chunk text"],
    ["sys-002", "jsonl-only chunk text"],
  ]);
  const entries = entriesFromSession(session, results, [{ source: "sys", index: 2 }]);
  assert.deepEqual(entries.map((e) => [e.source, e.chunkIndex, e.text]), [
    ["mic", 1, "processed chunk text"],
    ["sys", 2, "jsonl-only chunk text"],
  ]);
  // Status filtering still applies to processedChunks: a failed chunk with no
  // text stays out.
  const failed: Session = { ...session, processedChunks: [{ source: "mic", index: 1, wav: "mic-001.wav", status: "failed" }] };
  assert.deepEqual(entriesFromSession(failed, results), []);
});

// P3 row 9 (SPEC_SAFETY_NET_2026-10-31 §7): a late debounced writeAtomic must
// not overwrite the terminal session.json — dispose() awaits the in-flight
// write and cancels the pending flush.
test("progress writer dispose keeps the terminal session.json in place (P3 row 9)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-finalize-progress-"));
  try {
    const session: Session = {
      id: "test-progress",
      title: "Progress",
      mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z",
      chunkDurationSeconds: 30,
      sessionDir: dir,
      outputFile: join(dir, "transcript.md"),
      capturePid: null,
      status: "finalizing",
      processedChunks: [],
      lastError: null,
      autoStopReason: null,
      latestProcessedOffsetSeconds: 0,
      lastMeaningfulTextAtOffsetSeconds: null,
      hasMeaningfulText: true,
      tags: [],
    };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session, null, 2));
    const writer = createDebouncedProgressWriter(session);

    await writer.update({ phase: "final", done: 1, total: 10, message: null, pid: 1, updatedAt: new Date().toISOString() });
    // Second update within the debounce window schedules the timer.
    await writer.update({ phase: "final", done: 2, total: 10, message: null, pid: 1, updatedAt: new Date().toISOString() });
    // Let the scheduled flush fire and its write begin, then dispose while it
    // may still be in flight, and land the terminal record afterwards.
    await new Promise((r) => setTimeout(r, 1100));
    await writer.dispose();

    const terminal = { ...session, status: "done" as const, finalize: { phase: "done" as const, done: 10, total: 10, message: null, pid: 1, updatedAt: new Date().toISOString() } };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(terminal, null, 2));

    // Pre-fix: a pending or in-flight flush could land after the terminal
    // write and clobber it. Give any such late write ample time to show up.
    await new Promise((r) => setTimeout(r, 1500));
    const persisted = JSON.parse(await readFile(join(dir, "session.json"), "utf-8")) as Session;
    assert.strictEqual(persisted.status, "done");
    assert.strictEqual(persisted.finalize?.phase, "done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P3 row 10 (SPEC_SAFETY_NET_2026-10-31 §7): a failed speakers.json write used
// to be swallowed by .catch(() => {}) — rename/suggest then broke silently.
// The failure must surface as a warning while finalize continues.
test("finalize warns and continues when speakers.json is unwritable (P3 row 10)", async () => {
  const savedHome = process.env.HOME;
  const tempHome = mkdtempSync(join(tmpdir(), "meet-finalize-home-"));
  process.env.HOME = tempHome;
  const dir = mkdtempSync(join(tmpdir(), "meet-finalize-speakers-"));
  const meetingDir = mkdtempSync(join(tmpdir(), "meet-finalize-meeting-"));
  try {
    // Audible, done chunks with stored text so the diarize block runs and the
    // speakers.json write is reached.
    const wav = makeSineWav(440, 48000, 16000, 0.9);
    writeFileSync(join(dir, "mic-001.wav"), wav);
    writeFileSync(join(dir, "sys-001.wav"), wav);
    const records: EntryRecord[] = [
      { source: "mic", index: 1, timestamp: "14:30:00", text: "текст с микрофона", rmsDb: -30 },
      { source: "sys", index: 1, timestamp: "14:30:00", text: "текст с системного канала", rmsDb: -30 },
    ];
    await writeAtomic(join(dir, "entries.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const session: Session = {
      id: "test-speakers-write",
      title: "Speakers Write",
      mode: "full",
      startedAt: "2026-05-13T14:30:00.000Z",
      chunkDurationSeconds: 30,
      sessionDir: dir,
      outputFile: join(meetingDir, "transcript.md"),
      capturePid: null,
      status: "stopped",
      processedChunks: [
        { source: "mic", index: 1, wav: "mic-001.wav", status: "done" },
        { source: "sys", index: 1, wav: "sys-001.wav", status: "done" },
      ],
      lastError: null,
      autoStopReason: null,
      latestProcessedOffsetSeconds: 0,
      lastMeaningfulTextAtOffsetSeconds: null,
      hasMeaningfulText: true,
      tags: [],
    };
    await writeAtomic(join(dir, "session.json"), JSON.stringify(session, null, 2));

    // speakers.json as a DIRECTORY: the atomic rename lands (EISDIR/ENOTEMPTY)
    // → warn → finalize continues to the transcript rewrite.
    mkdirSync(join(meetingDir, "speakers.json"));

    const result = await finalizeSession(dir, { foreground: true, pauseForActiveRecording: false });

    assert.ok(
      result.warnings.some((w) => w.includes("speakers.json write failed")),
      `expected a speakers.json warning, got: ${JSON.stringify(result.warnings)}`,
    );
    // Finalize continued past the failed write.
    assert.ok(existsSync(join(meetingDir, "transcript.md")), "transcript must still be written");
    assert.ok(existsSync(dir) === false, "session completes normally (no unrecovered audio) and is cleaned up");
  } finally {
    process.env.HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(meetingDir, { recursive: true, force: true });
    rmSync(tempHome, { recursive: true, force: true });
  }
});
