import { test } from "node:test";
import { strict as assert } from "node:assert";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assignSpeakers, concatSysChunks } from "./diarization.js";
import { applyCaptureTiming } from "./capture-timing.js";
import { chunkToTimestamp } from "./assembler.js";
import { runFinalPass } from "./final-pass.js";
import { transcribeChunk } from "./transcriber.js";
import { makeBurstWav, makeSilentWav, makeSineWav } from "./audio-metrics.js";
import { DEFAULT_CONFIG } from "./types.js";
import type { Session, Config } from "./types.js";
import type { ResourcePressure, PressureSensor } from "./system-monitor.js";

function makePressure(over: Partial<ResourcePressure> = {}): ResourcePressure {
  return {
    cpuLoad1min: 9,
    cpuCores: 8,
    freeMemoryMb: 4096,
    whisperRunning: false,
    audioAnalysisRunning: false,
    overloaded: false,
    reason: null,
    ...over,
  };
}

function makeSession(sessionDir: string): Session {
  return {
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
  };
}

// Acceptance check for P1: an overloaded sensor + tiny per-pass budget must
// still let the pass RETURN (never hang) once the budget expires, and must
// actually invoke the gate. We use a digitally-silent chunk (inaudible → no
// whisper spawn) so this runs in CI with no whisper-cli binary.
test("runFinalPass — batch gate", async (t) => {
  let dir: string;
  const setup = (): { session: Session; config: Config } => {
    dir = mkdtempSync(join(tmpdir(), "meet-finalpass-gate-"));
    // Silent wav → rmsDb -Infinity < micRmsThresholdDb → inaudible, no whisper.
    writeFileSync(join(dir, "mic-001.wav"), makeSilentWav(16000));
    const session = makeSession(dir);
    // gateWhileRecording off: these cases test the load gate, and runFinalPass has no
    // recording-probe seam — a live recording on the dev machine would hold forever.
    const config: Config = { ...DEFAULT_CONFIG, gateHeavyPasses: true, gateWhileRecording: false, gateBudgetMs: 40 };
    return { session, config };
  };
  const teardown = () => rmSync(dir, { recursive: true, force: true });

  await t.test("calls the gate and returns once the pass budget expires (no hang)", async () => {
    const { session, config } = setup();
    try {
      let calls = 0;
      const sensor: PressureSensor = async () => {
        calls++;
        return makePressure({ overloaded: true, reason: "cpu 9.0/8c" });
      };
      const t0 = Date.now();
      const { entries } = await runFinalPass(session, config, undefined, undefined, undefined, sensor);
      const elapsed = Date.now() - t0;

      // Gate was invoked at least once (proves the pass wires it in).
      assert.ok(calls >= 1, `expected gate sensor to be called, got ${calls}`);
      // Budget-bounded: ~40ms (+slop), never hangs.
      assert.ok(elapsed < 2000, `expected budget-bound return, took ${elapsed}ms`);
      // Silent chunk → no text.
      assert.strictEqual(entries.length, 0);
    } finally {
      teardown();
    }
  });

  await t.test("resolves with no wait when the sensor reports not overloaded", async () => {
    const { session, config } = setup();
    try {
      let calls = 0;
      const sensor: PressureSensor = async () => {
        calls++;
        return makePressure({ overloaded: false });
      };
      const t0 = Date.now();
      await runFinalPass(session, config, undefined, undefined, undefined, sensor);
      const elapsed = Date.now() - t0;
      // P3 (§7 row 13): calls === 1 is the real assertion; the elapsed bound
      // is a generous hang bound only (CI runners are slow, 100ms flaked).
      assert.strictEqual(calls, 1);
      assert.ok(elapsed < 5000, `expected no wait, took ${elapsed}ms`);
    } finally {
      teardown();
    }
  });

  await t.test("does NOT invoke the gate when gateHeavyPasses is disabled", async () => {
    const { session } = setup();
    const config: Config = { ...DEFAULT_CONFIG, gateHeavyPasses: false };
    try {
      let calls = 0;
      const sensor: PressureSensor = async () => {
        calls++;
        return makePressure({ overloaded: true });
      };
      await runFinalPass(session, config, undefined, undefined, undefined, sensor);
      assert.strictEqual(calls, 0);
    } finally {
      teardown();
    }
  });
});

// P1 finding #1: a final-pass transcription error used to collapse into an
// empty string with no failure accounting, so finalization deleted the WAV as
// if it were silence. Audible failures must land in failedKeys — distinguishable
// from a successful silence verdict — while silent chunks never do.
test("runFinalPass — failure accounting", async (t) => {
  let dir: string;
  const setup = (): { session: Session; config: Config } => {
    dir = mkdtempSync(join(tmpdir(), "meet-finalpass-failed-"));
    // Audible chunk (needs a real transcription attempt) + silent chunk (gated, no spawn).
    writeFileSync(join(dir, "mic-001.wav"), makeSineWav(440, 16000, 16000, 0.9));
    writeFileSync(join(dir, "mic-002.wav"), makeSilentWav(16000));
    const session = makeSession(dir);
    // Bogus binary fails every spawn fast, without needing a real model.
    const config: Config = { ...DEFAULT_CONFIG, gateHeavyPasses: false, whisperBin: "/nonexistent/whisper-cli-nope" };
    return { session, config };
  };
  const teardown = () => rmSync(dir, { recursive: true, force: true });

  await t.test("audible failure is reported in failedKeys, silence is not", async () => {
    const { session, config } = setup();
    try {
      const { entries, failedKeys } = await runFinalPass(session, config);
      assert.deepStrictEqual(entries, []);
      assert.deepStrictEqual([...failedKeys].sort(), ["mic-001"]);
    } finally {
      teardown();
    }
  });

  await t.test("a live-text fallback preserves text and reports the decoder failure", async () => {
    const { session, config } = setup();
    try {
      const live = [{ source: "mic" as const, chunkIndex: 1, timestamp: "14:30:00", text: "live text" }];
      const { entries, failedKeys, completedKeys } = await runFinalPass(session, config, undefined, live);
      assert.deepStrictEqual([...failedKeys], ["mic-001"]);
      assert.equal(completedKeys.has("mic-001"), false);
      assert.strictEqual(entries.length, 1);
      assert.strictEqual(entries[0].text, "live text");
    } finally {
      teardown();
    }
  });

  await t.test("a successful audible empty result is completed, not failed", async () => {
    const { session, config } = setup();
    try {
      const whisperBin = join(dir, "empty-whisper.sh");
      writeFileSync(whisperBin, "#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-of\" ]; then echo '{\"transcription\":[]}' > \"$2.json\"; fi\n  shift\ndone\n");
      chmodSync(whisperBin, 0o755);
      const result = await runFinalPass(session, { ...config, whisperBin });
      assert.deepStrictEqual(result.entries, []);
      assert.strictEqual(result.failedKeys.size, 0);
      assert.ok(result.completedKeys.has("mic-001"));
      assert.ok(result.completedKeys.has("mic-002"));
    } finally {
      teardown();
    }
  });
});

// P2-2 (SPEC_SAFETY_NET_2026-10-31 §4.2): a WAV that cannot be read at all is
// a failure, not a successful silence verdict — it must land in failedKeys so
// finalize preserves the session instead of deleting the only recovery
// artifacts. Pre-fix the analyzer fabricated -Infinity and the chunk was
// marked completed.
test("runFinalPass — unreadable WAV routes to failedKeys", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-finalpass-unreadable-"));
  try {
    // A directory where the chunk file should be: readdir lists it, readFile fails.
    mkdirSync(join(dir, "mic-001.wav"));
    const session = makeSession(dir);
    const config: Config = { ...DEFAULT_CONFIG, gateHeavyPasses: false };
    const { entries, failedKeys, completedKeys } = await runFinalPass(session, config);
    assert.ok(failedKeys.has("mic-001"), "unreadable chunk must land in failedKeys");
    assert.ok(!completedKeys.has("mic-001"), "unreadable chunk must not be a completed silence verdict");
    assert.strictEqual(entries.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live and final passes transcribe brief quiet activity in a 30-second window", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-finalpass-brief-audio-"));
  try {
    const pattern = new Array<number>(1500).fill(0);
    pattern.fill(1, 600, 608);
    const wavPath = join(dir, "mic-001.wav");
    writeFileSync(wavPath, makeBurstWav(pattern, 20, 16000, 440, 0.003));
    writeFileSync(join(dir, "mic-002.wav"), makeSilentWav(480000));
    const whisperBin = join(dir, "whisper");
    writeFileSync(whisperBin, [
      "#!/bin/sh",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      '    -ojf) json=1 ;;',
      '    -of) if [ "$json" = 1 ]; then',
      `      echo '{"transcription":[{"offsets":{"from":12000,"to":12160},"text":"Да."}]}' > "$2.json"`,
      '    else',
      '      echo "Да." > "$2.txt"',
      '    fi; exit ;;',
      '  esac',
      '  shift',
      'done',
    ].join("\n"), { mode: 0o755 });
    const config = { ...DEFAULT_CONFIG, whisperBin, lowerProcessPriority: false, gateHeavyPasses: false };
    const session = { ...makeSession(dir), chunkDurationSeconds: 30 };
    const live = await transcribeChunk(wavPath, config, 1, "mic");
    const final = await runFinalPass(session, config);
    assert.ok((live.metrics?.rmsDb ?? Infinity) < config.micRmsThresholdDb);
    assert.equal(live.text, "Да.");
    assert.deepStrictEqual(final.entries.map(({ chunkIndex, text }) => [chunkIndex, text]), [[1, "Да."]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("full Whisper JSON splits a mixed segment into speaker turns on the PCM timeline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "meet-finalpass-segments-"));
  try {
    writeFileSync(join(dir, "sys-001.wav"), makeSilentWav(8000));
    writeFileSync(join(dir, "sys-003.wav"), makeSineWav(440, 32000, 16000, 0.3));
    const whisperBin = join(dir, "whisper");
    const payload = {
      transcription: [
        {
          offsets: { from: 100, to: 1950 },
          text: " Согласуем? Нет.",
          tokens: [
            { text: "[_BEG_]", offsets: { from: 0, to: 0 } },
            { text: " Согла", offsets: { from: 100, to: 500 } },
            { text: "суем", offsets: { from: 500, to: 900 } },
            { text: "?", offsets: { from: 900, to: 1400 } },
            { text: " Нет", offsets: { from: 1400, to: 1950 } },
            { text: ".", offsets: { from: 1950, to: 1950 } },
          ],
        },
      ],
    };
    const output = "echo '" + JSON.stringify(payload) + "' > \"$2.json\"";
    writeFileSync(whisperBin, "#!/bin/sh\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-of\" ]; then " + output + "; exit; fi\n  shift\ndone\n", { mode: 0o755 });
    const session = { ...makeSession(dir), chunkDurationSeconds: 30 };
    const config = {
      ...DEFAULT_CONFIG, whisperBin, gateHeavyPasses: false,
      lowerProcessPriority: false, normalizeForWhisper: false,
    };
    const { entries } = await runFinalPass(session, config);
    const { offsets } = await concatSysChunks(dir);
    assert.deepStrictEqual(offsets.get(3), { start: 0.5, end: 2.5 });
    const speakers = [
      { speaker: "A", start: 0.5, end: 1.5 },
      { speaker: "B", start: 1.5, end: 2.5 },
    ];
    assert.equal(entries.length, 1);
    const labeled = applyCaptureTiming(assignSpeakers(entries, speakers, offsets), session, new Map());
    assert.deepStrictEqual(labeled.map(({ chunkIndex, chunkSpan, speaker, text }) => (
      { chunkIndex, chunkSpan, speaker, text }
    )), [
      { chunkIndex: 3, chunkSpan: { fromMs: 100, toMs: 900 }, speaker: "Speaker 1", text: "Согласуем?" },
      { chunkIndex: 3, chunkSpan: { fromMs: 1400, toMs: 1950 }, speaker: "Speaker 2", text: "Нет." },
    ]);
    assert.equal(labeled[1].timestamp, chunkToTimestamp(3, 30, session.startedAt, 1400));
    const untimed = { ...entries[0], words: undefined };
    assert.deepStrictEqual(assignSpeakers([untimed], speakers, offsets), [{ ...untimed, speaker: "Unknown" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acoustic echo follows capture time across missing and incomplete chunks", async (t) => {
  const pattern = [0, 1, 0, 0.4, 1, 0, 0.7, 0, 1, 0.3, 0, 1];
  const sessionStart = Date.parse(makeSession("").startedAt);
  const config = {
    ...DEFAULT_CONFIG,
    gateHeavyPasses: false,
    lowerProcessPriority: false,
    whisperBin: "/usr/bin/false",
  };

  async function check(
    files: Array<{ name: string; frames: number[]; anchors?: Array<[number, number]> }>,
    expected: number[],
  ) {
    const dir = mkdtempSync(join(tmpdir(), "meet-echo-clock-"));
    try {
      for (const { name, frames, anchors } of files) {
        const path = join(dir, name + ".wav");
        writeFileSync(path, makeBurstWav(frames));
        if (anchors) {
          writeFileSync(path + ".timing.json", JSON.stringify(anchors.map(([frame, timeMs]) => ({
            sampleOffset: frame * 1600,
            unixMs: sessionStart + timeMs,
          }))));
        }
      }
      const result = await runFinalPass(makeSession(dir), config);
      assert.deepEqual([...result.echoCorrelatedMicIndices], expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  await t.test("matches across short system chunks with unrelated indices", async () => {
    await check([
      { name: "mic-001", frames: pattern, anchors: [[0, 30000]] },
      { name: "sys-003", frames: pattern.slice(0, 6), anchors: [[0, 30000]] },
      { name: "sys-004", frames: pattern.slice(6), anchors: [[0, 30600]] },
    ], [1]);
  });

  await t.test("keeps the nominal gap left by a missing legacy WAV", async () => {
    await check([
      { name: "mic-002", frames: pattern },
      { name: "sys-001", frames: pattern.slice(0, 6) },
      { name: "sys-003", frames: pattern.slice(6) },
    ], []);
  });

  await t.test("does not join frames across a pause hidden inside a WAV", async () => {
    await check([
      { name: "mic-001", frames: pattern, anchors: [[0, 0]] },
      { name: "sys-001", frames: pattern, anchors: [[0, 0], [6, 10000]] },
    ], []);
  });

  await t.test("matches a genuine echo when both channels resume after a pause", async () => {
    await check([
      { name: "mic-001", frames: pattern, anchors: [[0, 0], [6, 10000]] },
      { name: "sys-001", frames: pattern, anchors: [[0, 0], [6, 10000]] },
    ], [1]);
  });
});
