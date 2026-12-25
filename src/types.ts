import { DEFAULT_TRIGGERS_PATH } from "./triggers.js";
import { DEFAULT_PHRASEBOOK_PATH } from "./phrasebook.js";
import { DEFAULT_VOCABULARY_PATH } from "./vocabulary.js";
import type { GitContext } from "./git-context.js";

export type CaptureMode = "full" | "mic";

export interface Chunk {
  source: "mic" | "sys";
  index: number;
  wav: string;
  status: "done" | "failed" | "pending";
  speaker?: string;
}

export type SessionStatus = "recording" | "stopped" | "queued" | "finalizing" | "paused" | "waiting" | "done" | "error";

export interface FinalizeProgress {
  phase: "stopping" | "live" | "final" | "write" | "diarize" | "ab" | "done" | "waiting" | "error";
  done: number;
  total: number;
  message: string | null;
  pid: number | null;
  updatedAt: string;
}

export interface Session {
  id: string;
  title: string;
  mode: CaptureMode;
  startedAt: string;
  chunkDurationSeconds: number;
  sessionDir: string;
  outputFile: string;
  capturePid: number | null;
  status: SessionStatus;
  processedChunks: Chunk[];
  lastError: string | null;
  autoStopReason: "max_duration" | "no_text_timeout" | "calendar_hard_cap" | null;
  latestProcessedOffsetSeconds: number;
  lastMeaningfulTextAtOffsetSeconds: number | null;
  hasMeaningfulText: boolean;
  tags?: string[];
  gitContext?: GitContext | null; // captured at `meet start` (--repo or cwd); persisted into meta.md as a "- Repo:" line
  attendees?: string[]; // captured at `meet start` (--attendees, from calendar auto-start); folded into whisper prompt + speakers.json
  finalize?: FinalizeProgress;
}

export interface Config {
  modelPath: string;
  liveModelPath: string;
  finalModelPath: string;
  importModelPath: string;
  finalRetranscribe: boolean;
  keepLiveTranscript: boolean;
  outputDir: string;
  chunkDurationSeconds: number;
  language: string;
  whisperBin: string;
  captureBin: string;
  prompt: string;
  opencodeBin: string;
  micVoiceProcessing: boolean;
  silenceGate: boolean;
  micRmsThresholdDb: number;
  sysRmsThresholdDb: number;
  normalizeForWhisper: boolean;
  whisperEntropyThreshold: number;
  whisperLogprobThreshold: number;
  whisperNoSpeechThreshold: number;
  finalEntropyThreshold: number;
  finalLogprobThreshold: number;
  finalNoSpeechThreshold: number;
  finalBeamSize: number;
  finalBestOf: number;
  maxDurationMinutes: number;
  noTextTimeoutMinutes: number;
  calendarCapAutoExtend: boolean;
  calendarCapAutoExtendStepMinutes: number;
  calendarCapAutoExtendActivityWindowMinutes: number;
  calendarCapAutoExtendMaxLagChunks: number;
  calendarCapWarningLeadMinutes: number;
  phrasebookPath: string;
  phrasebookReload: boolean;
  // Raw regex rules (entry.regex: true) run unsandboxed on the live
  // transcription path with no timeout — a catastrophic-backtracking pattern
  // can stall the whole pipeline. Off by default; literal/word-boundary rules
  // (escaped, so no backtracking risk) are unaffected by this flag.
  phrasebookAllowRegex: boolean;
  diarizationEnabled: boolean;
  diarizationMinOverlap: number;
  // Cross-channel echo filtering (final pass only, SPEC_MIC_ECHO_FILTERING_2026-08-05).
  // Share of its tokens a copy must repeat, in order, in the other channel's
  // speech at the same time before it is dropped as echo — in either channel:
  // of two overlapping copies the fuller one stays. Copies under eight words
  // are dropped only on an exact match. Whole-chunk text falls back to the
  // sys {N-1,N,N+1} neighbourhood (asymmetric coverage, not symmetric Jaccard).
  micEchoCoverageThreshold: number;
  // P2: minimum envelope correlation with the sys timeline on the capture
  // clock (best lag within ±500 ms) for a mic chunk to even be considered
  // for the audio echo gate.
  micEchoCorrelationThreshold: number;
  // P2: minimum echoFraction (share of audible mic frames explained by an
  // aligned sys frame) to drop the chunk. Conservative by design — a chunk
  // where the user talks over the far end keeps some sys-silent mic frames,
  // which pulls this below the threshold and keeps the entry.
  micEchoFractionThreshold: number;
  // S2: opt-in parallel offline-VBx diarization pass for A/B comparison
  // against the primary online pipeline. Writes diarization-ab-report.json;
  // never touches transcript.md.
  diarizationAbPass: boolean;
  analysisBin: string;
  parakeetComparePass: boolean;
  attentionAlerts: boolean;
  triggersPath: string;
  triggersReload: boolean;
  vocabularyPath: string;
  vocabularyReload: boolean;
  attentionCooldownSeconds: number;
  attentionRecapEntries: number;
  attentionSound: string;
  // macOS notification when finalization finds the system-audio channel
  // effectively empty (the call app playing to a non-default output). The
  // same missetting then silently ruins every following call, and the log
  // warning is easy to miss. The notice in transcript.md is unconditional.
  sysChannelNotify: boolean;
  summaryEnabled: boolean;
  summaryIntervalChunks: number;
  summaryTopN: number;
  summaryWindowMaxEntries: number;
  summaryMinEntries: number;
  summaryCpuThresholdLoad: number;
  summaryMemThresholdMb: number;
  summaryCatchupIntervalMs: number;
  opencodeIndexPass: boolean;
  gateHeavyPasses: boolean;
  gateBudgetMs: number;
  // Heavy-pass throttle (src/system-monitor.ts throttleHold): while any
  // recording is active, batch passes (final/parakeet/diarize) hold instead of
  // competing with a live call for CPU/Metal. Unbounded by design — a
  // back-to-back calendar call should always win over a stale finalization.
  gateWhileRecording: boolean;
  // 1-min loadavg above which heavy passes back off. 0 = auto: 70% of the
  // reported core count (loadavg is a runqueue depth, so cores is the unit).
  gateLoadAvg: number;
  // Free (free + inactive) memory in MB below which heavy passes back off.
  gateFreeMemMb: number;
  gatePollMs: number;
  speakerRegistryEnabled: boolean;
  speakerMatchThreshold: number;
  speakerRegistryPath: string;
  // Live per-chunk speaker identification (src/live-speakers.ts): after each
  // transcribed chunk, `AudioAnalysis embed` extracts a voiceprint and the
  // speaker registry labels the entry in real time. Read-only against the
  // registry — enrollment stays finalize-only. Gated on speakerRegistryEnabled.
  liveSpeakerLabels: boolean;
  // Chunk-level voiceprints sit lower against pooled registry centroids than
  // pooled-vs-pooled comparisons, hence a dedicated threshold below
  // speakerMatchThreshold.
  liveSpeakerMatchThreshold: number;
  // Diarizes the mic channel. A call that never went through this Mac (a
  // phone on speaker) lands entirely on mic, and a no-headset call carries the
  // remote party's bleed beside the user's voice; whole-chunk attribution
  // cannot split either. Splits mic clusters into "Me" vs "Speaker N" using
  // the speaker registry's isSelf-flagged voiceprint: a cluster clears
  // speakerMatchThreshold against it to be "Me", and when nothing clears the
  // threshold only clusters far under it (MIC_SELF_FAR_MARGIN, finalize.ts)
  // become speakers. Opt-in: an extra CoreML pass per meeting, same
  // convention as diarizationAbPass.
  micDiarizationEnabled: boolean;
  // Mic-channel echo attribution (src/mic-echo.ts): without a headset the
  // remote party's voice leaks through the speakers into the mic and is
  // labeled "Me". After sys diarization, mic chunks with acoustic bleed
  // evidence (P2 envelope correlation) are embedded and voice-matched against
  // the sys speakers: confident matches are dropped as echo when the sys text
  // already covers the content, otherwise relabeled "Me" -> "Speaker N".
  // Self-voiceprint protection needs speakerRegistryEnabled + enroll-self;
  // runs read-only against the registry either way.
  micEchoAttribution: boolean;
  // Echo-degraded chunk voiceprints score below clean pooled comparisons —
  // same rationale as liveSpeakerMatchThreshold sitting under
  // speakerMatchThreshold.
  micEchoMatchThreshold: number;
  // P3: spawn whisper-cli / AudioAnalysis under `taskpolicy -c utility` so the
  // Swift audio capture (which keeps default priority) never starves during a
  // live recording. Fail-opens to no wrapping when taskpolicy is unavailable.
  lowerProcessPriority: boolean;
  // P5: live-queue lag (in chunks) above which the status line warns. Visibility only — no dropping.
  liveQueueLagWarnChunks: number;
  // Menu bar app: explicit override for the `meet` runner (dist/main.js). Empty string →
  // auto-resolved by `meet bin-path` (realpath of the running main + `which node`).
  menuBarMeetBin: string;
}

export interface TranscribeOptions {
  modelPath?: string;
  pass?: "live" | "final";
  attendees?: string[];
}

export interface MeetingStats {
  title: string;
  date: Date;
  mode: string;
  tags: string[];
  repo?: { repoName: string; headSha: string; branch: string | null } | null;
  durationSeconds: number | null;
  wordCount: number;
  talkTime?: { me: number; others: number; speakerCount: number };
  dayOfWeek: number;
  hour: number;
  weekKey: string;
  monthKey: string;
}

export interface TimedWord {
  fromMs: number;
  toMs: number;
  text: string;
}

export interface TranscriptEntry {
  source: "mic" | "sys" | "file";
  chunkIndex: number;
  timestamp: string;
  text: string;
  speaker?: string;
  chunkSpan?: { fromMs: number; toMs: number };
  words?: TimedWord[];
}

export interface EntryRecord {
  source: "mic" | "sys";
  index: number;
  timestamp: string;
  text: string;
  rmsDb: number;
  speaker?: string;
}

export const DEFAULT_CONFIG: Config = {
  modelPath: "~/.meet/models/ggml-small.bin",
  liveModelPath: "~/.meet/models/ggml-small.bin",
  finalModelPath: "~/.meet/models/ggml-medium.bin",
  importModelPath: "",
  finalRetranscribe: true,
  keepLiveTranscript: true,
  outputDir: "~/Meetings",
  chunkDurationSeconds: 30,
  language: "ru",
  whisperBin: "whisper-cli",
  captureBin: "",
  prompt: "Разговор на русском языке. Консультация, обсуждение, вопросы и ответы.",
  opencodeBin: "opencode",
  micVoiceProcessing: false,
  silenceGate: true,
  micRmsThresholdDb: -60,
  sysRmsThresholdDb: -65,
  normalizeForWhisper: true,
  whisperEntropyThreshold: 2.4,
  whisperLogprobThreshold: -1.0,
  whisperNoSpeechThreshold: 0.6,
  finalEntropyThreshold: 1.5,
  finalLogprobThreshold: -1.5,
  finalNoSpeechThreshold: 0.7,
  finalBeamSize: 5,
  finalBestOf: 3,
  maxDurationMinutes: 75,
  noTextTimeoutMinutes: 10,
  calendarCapAutoExtend: true,
  calendarCapAutoExtendStepMinutes: 5,
  calendarCapAutoExtendActivityWindowMinutes: 3,
  calendarCapAutoExtendMaxLagChunks: 2,
  calendarCapWarningLeadMinutes: 5,
  phrasebookPath: DEFAULT_PHRASEBOOK_PATH,
  phrasebookReload: true,
  phrasebookAllowRegex: false,
  diarizationEnabled: true,
  diarizationMinOverlap: 0.3,
  micEchoCoverageThreshold: 0.75,
  micEchoCorrelationThreshold: 0.6,
  micEchoFractionThreshold: 0.9,
  diarizationAbPass: false,
  analysisBin: "",
  parakeetComparePass: true,
  attentionAlerts: true,
  triggersPath: DEFAULT_TRIGGERS_PATH,
  triggersReload: true,
  vocabularyPath: DEFAULT_VOCABULARY_PATH,
  vocabularyReload: true,
  attentionCooldownSeconds: 60,
  attentionRecapEntries: 3,
  attentionSound: "Glass",
  sysChannelNotify: true,
  summaryEnabled: true,
  summaryIntervalChunks: 8,
  summaryTopN: 5,
  summaryWindowMaxEntries: 200,
  summaryMinEntries: 8,
  summaryCpuThresholdLoad: 6,
  summaryMemThresholdMb: 768,
  summaryCatchupIntervalMs: 30_000,
  opencodeIndexPass: false,
  gateHeavyPasses: true,
  gateBudgetMs: 120_000,
  gateWhileRecording: true,
  gateLoadAvg: 0,
  gateFreeMemMb: 2048,
  gatePollMs: 5_000,
  speakerRegistryEnabled: false,
  speakerMatchThreshold: 0.75,
  speakerRegistryPath: "~/.meet/speakers/registry.json",
  liveSpeakerLabels: true,
  liveSpeakerMatchThreshold: 0.7,
  micDiarizationEnabled: false,
  micEchoAttribution: true,
  micEchoMatchThreshold: 0.7,
  lowerProcessPriority: true,
  liveQueueLagWarnChunks: 8,
  menuBarMeetBin: "",
};
