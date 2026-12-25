---
layout: default
title: Features
description: Every feature in meet — dual-channel capture, local whisper.cpp transcription, speaker diarization, live attention alerts, rolling summary, crash safety, and more.
---

# Features

<p class="lead">An exhaustive catalog of what <strong>meet</strong> does today. The CLI is the source of truth in <code>src/cli.ts</code>; this page mirrors it.</p>

<!-- FEATURES:core-recording -->
## Core recording

- **Menu bar app** — `native/MenuBar/` builds a Dock-less `Meet.app` that drives `meet` headlessly from the menu bar: click Start and recording begins instantly under a default title — no naming popup; rename via "Rename Meeting…" or the title field in either tag window, with start/stop/pause/extend all without a terminal. Optional launch-at-login; reuses the full pipeline via shell-out + POSIX signals. The menu's last line and the Settings footer show the version (`version` from `package.json`, written into the app at build time — the same number `meet --version` prints).
- **Notch transcript panel** (14"/16" MacBook Pro, M1 Pro+) — while recording, hover the physical notch to reveal a scrollable live tail of the transcript that stays put while you read (new entries flow in below; optional auto-scroll toggle); right-click any line to copy that utterance, or copy the whole text from the panel button; hides again when you move away.
- **In-call notes** — the panel's "Заметка" button opens a multi-line composer under the still-live transcript: ⌘Enter saves, Esc cancels, and a note in progress is never collapsed out from under you. Notes are appended to `notes.md` in the meeting folder, each stamped with the wall-clock time the button was clicked — the same clock the finalized transcript uses, so a note lines up with what was said around it.
- **Calendar auto-start** — enable "Auto-Record Calendar Calls" in the menu bar to auto-start recording the moment a scheduled event with a Zoom/Meet/Teams/Webex/Whereby/Telemost/Jazz/Kontur link begins. No confirmation dialog; declined events, all-day events, and Free/OOO blocks are skipped. An active call can extend in 5-minute steps past its scheduled end plus grace, up to a 2× scheduled-length ceiling trimmed before a known next event. Silence stops at the current cap; manual Extend +15m takes control. The idle menu shows the next qualifying event.
- **Foreground meeting recording** — `meet start "Title"` records mic + system audio, transcribes chunks live, and blocks the terminal until you stop.
- **Mic-only mode** — `meet start --mic "Title"` for in-person meetings, interviews, or a phone on speaker.
- **Dual-channel capture** — Swift `AudioCapture` records mic (AVAudioEngine + VoiceProcessing IO) and system audio (ScreenCaptureKit) in parallel into atomic 30s WAV chunks; `excludesCurrentProcessAudio` prevents feedback loops.
- **Atomic chunk handoff** — writes `*.wav.tmp`, finalizes the header, then renames to `*.wav`. The pipeline never transcribes a half-written file.
- **VoiceProcessing echo cancellation** — `--voice-processing` (opt-in) for cleaner audio when you're not wearing headphones.
- **Auto-stop** — configurable max duration (`--max-duration`, default 75 min) and no-speech timeout (`--text-timeout`, default 10 min).
- **Capture-side silence timeout** — `--silence <sec>` stops the capture after N seconds of silence.
- **In-recording hotkeys** — `q` stop & finalize in background · `s` stop in foreground · `n` finish & start the next meeting · `p` pause/resume · `e` extend cap +15 min · `a` ask opencode. (Cyrillic aliases: `й ы т ф у`.)
<!-- /FEATURES:core-recording -->

<!-- FEATURES:transcription-quality -->
## Transcription quality

- **Local whisper.cpp (Metal)** — every chunk transcribed on-device with `whisper-cli`; GPU on by default, no network.
- **Two-model strategy** — small model (`ggml-small.bin`, 466 MB) live for low latency; medium model (`ggml-medium.bin`, ~1.5 GB) on the final pass.
- **Russian-optimized, configurable** — defaults to `-l ru`; any whisper-supported language via `config.language`.
- **Noise & hallucination filter** — `cleanText()` drops `[music]`, `♪`, subtitle credits, and "thank you for watching"-style artifacts.
- **Tuned whisper flags** — `--suppress-nst --entropy-thold 2.4 --logprob-thold -1.0 --no-speech-thold 0.6`.
- **Custom vocabulary** — hot-reloadable `vocabulary.json` folds rare names/jargon into whisper's `--prompt` (a soft bias, not a hard override).
- **Phrasebook** — hot-reloadable `phrasebook.json` applies regex/text replacements (with `$1`–`$9` backrefs) to all transcript output.
<!-- /FEATURES:transcription-quality -->

<!-- FEATURES:speaker-identification -->
## Speaker identification

- **Source labels** — live, mic is `Me` and system audio is `Others`; no diarization needed.
- **Speaker diarization** — on the final pass, system audio is concatenated and run through FluidAudio's diarizer to relabel entries as `Speaker 1`, `Speaker 2`… by first appearance. Writes `speakers.json`.
- **Mic echo attribution** — timed mic utterances are checked separately on the capture clock, including across chunk boundaries. A remote voice match is dropped when overlapping system speech contains the same words, or labeled with the remote speaker when the mic has the only copy. An enrolled self print (`meet speakers enroll-self`) protects your voice from relabeling. This pass runs when mic diarization did not split the channel.
- **Mic-channel diarization** (`micDiarizationEnabled`, opt-in) — separates `Me` (self print) and other voices in microphone audio. On speaker calls, Meet matches leaked voices to system speakers by voiceprint first and by overlapping speech on the capture clock second. This handles pauses and different chunk numbers across channels. A local guest receives a separate `Speaker N` label. When nobody sounds like you — you stayed silent, or the call never reached this Mac — voices clearly unlike your enrolled voice still get speaker labels instead of `Me`; voices close to it keep `Me`, so bad audio cannot rename you. The decision (voices found, their score against yours, resulting labels) is recorded in `speakers.json` under `micDiarization`. Lines of a relabelled voice that repeat what the system channel says at the same time are dropped, short ones included. Record your voice with `meet speakers enroll-self` before enabling.
- **Speaker rename** — `meet rename <dir> "Speaker 1" "Женя"` patches the label across `transcript*.md`, `index.md`, and `speakers.json` (idempotent).
- **Cross-session speaker registry** (opt-in, biometric) — stores voice embeddings and matches known voices across meetings. Samples below the final match threshold create separate unnamed entries. Confirmed duplicates can be joined with `meet speakers merge`.
- **Live speaker labels** (needs the registry) — during recording, each transcribed chunk gets an on-device voiceprint (`AudioAnalysis embed`, ~0.3 s on the ANE). A clear match at or above the configured threshold can show the person's name in the live transcript and notch panel. A near match below the threshold can reuse an anonymous `Speaker N` label. The live pass reads the registry and the final pass assigns the final labels.
- **Talk-time statistics** — per-speaker duration & percentage, rendered as a `## Talk Time` footer on every finalized transcript.
- **Speaker-name suggestions** — `meet speakers suggest <dir>` prints talk time, registry match confidence, and (for calendar-auto-started meetings) the attendee list against still-unnamed speakers, with copy-pasteable `meet rename` lines. Never renames on its own.
- **Voice review & naming** — `meet speakers identify [id]` lists unnamed registry voices by total talk time with sampled utterances and near-identical duplicate candidates (cosine ≥ 0.65, `--dup-threshold`); `meet speakers review [id]` is the interactive loop — per voice it shows the three newest meetings with utterances and asks for a name (skip / more / quit); `meet speakers name <id> <name>` names a voice and backfills it across every past meeting that heard it; `meet speakers merge <keep> <drop>` collapses duplicate rows.
<!-- /FEATURES:speaker-identification -->

<!-- FEATURES:ab-comparison -->
## A/B comparison passes

- **Parakeet-TDT pass** (`parakeetComparePass`, default on) — re-transcribes the same chunks with Parakeet-TDT and writes `transcript.parakeet.md` + `ab-report.json` for manual comparison.
- **Diarizer A/B pass** (`diarizationAbPass`, opt-in) — re-diarizes with the offline VBx pipeline and writes `diarization-ab-report.json` (agreement %, swaps, talk-time deltas, embedding cosine). Never touches `transcript.md`.
<!-- /FEATURES:ab-comparison -->

<!-- FEATURES:live-attention -->
## Live attention & summary

- **Trigger-word alerts** — watches live system-audio transcription (never your own mic) for words in `triggers.json` (typically your name) and fires a macOS notification + terminal recap. Rate-limited.
- **Live extractive summary** — a rolling `summary.md` next to `transcript.md`: TextRank key points, candidate action items, and participants. Runs every ~2 min and pauses under CPU/memory pressure.
- **opencode Q&A mid-call** — press `a` to ask a question about the live transcript.
<!-- /FEATURES:live-attention -->

<!-- FEATURES:finalization -->
## Finalization pipeline

- **Final retranscription pass** — Whisper emits timestamped speech segments from each chunk. Diarization labels segments by overlap with speech intervals and uses word timings when available to split a segment across a speaker change. Ambiguous speech is labeled `Unknown`. With a current AudioCapture build, final timestamps follow the capture clock through pauses and capture restarts. Consecutive segments of one speaker share a line until a pause of two seconds. When mic and system audio both carry the same speech, the fuller copy stays and the other is dropped as echo once it repeats enough of its words in order; copies under eight words are dropped only on an exact match.
- **Silence gating** — when enabled, live transcription, final passes, and recovery keep a chunk when its RMS reaches the channel threshold or when five consecutive 20 ms frames reach it. This lets short replies through in otherwise quiet chunks.
- **Live text fallback** — Meet retains audio for `meet finalize` after an interrupted final transcription pass. If a chunk with draft text fails to decode or returns an empty result, Meet can keep the draft and audio for retry. A retry skips draft text for chunks already removed as echo and can still use a new decode.
- **Sorted markdown rewrite** — entries interleaved by timestamp, `Me` / `Speaker N`, with the Talk Time footer.
- **Background or foreground finalize** — foreground `meet finalize <dir>` exits with status `1` when the session needs another attempt. Use `--background` to return the terminal after launch and `meet status` to check progress.
- **opencode index** (`opencodeIndexPass`, opt-in) — generates `index.md` (Summary / Decisions / Action Items). Fails open.
<!-- /FEATURES:finalization -->

<!-- FEATURES:post-processing -->
## Post-processing

- **Git repo context** — `meet start --repo <path>` (default: cwd) attaches a `- Repo: name @ sha (branch)` line to `meta.md`. `meet link <dir> <repoPath>` re-attaches it later. Pure local, no network.
- **Interactive tag picker** — tag meetings from `tags.md` when recording stops (skipped in `--headless`).
- **Meeting metadata** — every meeting writes `meta.md` (title, date, mode, tags, repo).
- **HTML dashboard** — `meet dashboard` generates a filterable `~/Meetings/dashboard.html` (stats, tags, repo column).
<!-- /FEATURES:post-processing -->

<!-- FEATURES:import-batch -->
## Import & batch

- **File import** — `meet transcribe <files...>` converts m4a/mp4/wav/etc. via ffmpeg and transcribes the whole file for better context.
- **Batch** — `meet transcribe *.m4a` transcribes many files; titles from filenames; auto-tagged `batch-transcription`.
- **Import-side index** — `index.md` (Summary / Decisions / Action Items) for imports; opt in with `--index` (sends the transcript to your configured opencode provider, which may be remote — off by default).
<!-- /FEATURES:import-batch -->

<!-- FEATURES:reliability -->
## Reliability & performance

- **File-based locks** — active-recording, per-session finalizer (`O_EXCL`), and a global final-pass lock that serializes heavy medium-model passes system-wide. All auto-clean stale entries via `isPidAlive`.
- **Atomic writes** — every persistent write is `.tmp` → `rename()`.
- **Calendar cap evidence** — `meta.md` retains the auto-stop reason; a one-shot macOS notification warns near the calendar hard ceiling.
- **Append-only transcript log** — `entries.jsonl` is the durable source of truth; live-transcribed text is never lost, even if the final model is missing.
- **Stale-session detection** — `meet start` warns about orphaned sessions and prints the `meet finalize` recovery command.
- **System-pressure gates** — heavy passes back off under load; the **live path stays un-gated** so recording never stalls.
- **Process priority** — whisper-cli + AudioAnalysis spawn under `taskpolicy -c utility` so audio capture keeps priority.
- **Live queue lag visibility** — the status line turns yellow when transcription backs up (~2 min). Visibility only — no chunk dropping.
- **Empty system-audio warning** — when a call's audio never reaches the system channel (the app playing to a non-default output), the finalized transcript opens with a notice that participants may be labelled "Me" or be missing, and a macOS notification arrives after finalization (`sysChannelNotify`).
<!-- /FEATURES:reliability -->

<!-- FEATURES:cli-reference -->
## CLI reference

<div class="table-wrap" markdown="1">

| Command | Description |
|---|---|
| `meet start "Title"` | Record mic + system audio (foreground) |
| `meet start --mic "Title"` | Record mic only |
| `meet transcribe <files...>` | Transcribe audio/video files |
| `meet setup` | Check dependencies and configuration |
| `meet doctor [mic\|full]` | 12-second capture health check + diagnostics |
| `meet list` | List past meetings |
| `meet finalize <sessionDir>` | Finalize a stopped recording (`--background`) |
| `meet tag <sessionDir> <tags...>` | Replace the tag selection of a running session |
| `meet status` | Show active recording/finalization jobs |
| `meet rename <dir> <id> <name>` | Rename a diarized speaker label |
| `meet link <dir> <repoPath>` | Attach/replace git repo context |
| `meet speakers list / forget` | Cross-session speaker registry management |
| `meet speakers suggest <dir>` | Suggest speaker names from calendar attendees + registry matches |
| `meet speakers identify [id]` | Review unnamed registry voices: talk time, utterances across meetings, duplicate candidates |
| `meet speakers review [id]` | Interactive naming: per voice, newest meetings + utterances, then type a name or skip |
| `meet speakers name <id> <name>` | Name a registry voice and backfill the name across past meetings (`--no-backfill` skips them) |
| `meet speakers merge <keep> <drop>` | Merge a duplicate registry voice into another |
| `meet dashboard` | Generate HTML dashboard |
| `meet bin-path` | Print resolved runner paths (used by the menu bar app) |
| `meet model [name]` | List whisper models / hot-swap the live model (applies from the next chunk); `--final` targets the finalization model |

</div>

### `start` options

<div class="table-wrap" markdown="1">

| Option | Description | Default |
|---|---|---|
| `--mic` | Mic-only mode | off |
| `--silence <sec>` | Capture silence timeout (0 = off) | 0 |
| `--max-duration <min>` | Auto-stop after N minutes | 75 |
| `--calendar-hard-cap <min>` | Internal calendar launcher ceiling; requires a smaller explicit `--max-duration` | none |
| `--text-timeout <min>` | Auto-stop after N processed min with no text | 10 |
| `--voice-processing` | Enable VoiceProcessing IO echo cancellation | off |
| `--headless` | Suppress the post-start popup (menu-bar / scripted use) | off |
| `--no-summary` | Disable live extractive summary | off |
| `--repo <path>` | Attach git repo context from `<path>` | cwd |
| `--attendees <names>` | Attendee names (from calendar auto-start); repeatable, one occurrence per name | none |

</div>
<!-- /FEATURES:cli-reference -->

<!-- FEATURES:config-reference -->
## Key configuration (`~/.meet/config.json`)

<div class="table-wrap" markdown="1">

| Flag | Default | Category |
|---|---|---|
| `finalRetranscribe` | `true` | Final retranscription pass |
| `calendarCapAutoExtend` | `true` | Adaptive extension for eligible calendar recordings |
| `calendarCapAutoExtendStepMinutes` | `5` | Minutes granted per extension |
| `calendarCapAutoExtendActivityWindowMinutes` | `3` | Recent processed-text activity window |
| `calendarCapAutoExtendMaxLagChunks` | `2` | Queue lag above which a silent cap decision is deferred |
| `calendarCapWarningLeadMinutes` | `5` | Warning window before the hard ceiling |
| `chunkDurationSeconds` | `30` | Audio chunk duration (matches whisper's 30s window) |
| `silenceGate` | `true` | Silence gating |
| `diarizationEnabled` | `true` | Speaker diarization |
| `diarizationMinOverlap` | `0.3` | Diarization fallback threshold |
| `micDiarizationEnabled` | `false` | Diarize the mic channel too — splits multi-voice mic recordings (in-person calls) into Me/Speaker N and folds leaked remote speech into the sys speakers' labels on speaker calls; needs `meet speakers enroll-self`. With no match to your voice, voices scoring more than 0.25 below `speakerMatchThreshold` against it become speakers |
| `parakeetComparePass` | `true` | Parakeet A/B pass |
| `diarizationAbPass` | `false` | Diarizer A/B (opt-in) |
| `opencodeIndexPass` | `false` | `index.md` generation (opt-in) |
| `speakerRegistryEnabled` | `false` | Cross-session registry (opt-in, biometric) |
| `speakerMatchThreshold` | `0.75` | Minimum cosine for updating an existing voiceprint during finalization. Below this threshold, the voice gets a separate unnamed entry for review. |
| `liveSpeakerLabels` | `true` | Live per-chunk speaker labels (needs the registry) |
| `liveSpeakerMatchThreshold` | `0.7` | Minimum cosine for live registry identification. A near match can reuse an anonymous session label. |
| `micEchoAttribution` | `true` | Mic echo attribution on finalize (no-headset "Me" mislabels) |
| `micEchoCoverageThreshold` | `0.75` | Share of its words a cross-channel echo copy must repeat, in order, to be dropped. Of two overlapping copies the fuller one stays. Raise toward `1` to keep more near-duplicates. |
| `micEchoMatchThreshold` | `0.7` | Mic echo attribution match threshold |
| `attentionAlerts` | `true` | Live trigger-word alerts |
| `sysChannelNotify` | `true` | macOS notification when finalization finds the system audio channel effectively empty (the transcript notice is written regardless) |
| `summaryEnabled` | `true` | Live extractive summary |
| `gateHeavyPasses` | `true` | System-pressure gates |
| `gateWhileRecording` | `true` | Pause heavy passes while a recording is active |
| `gateLoadAvg` | `0` (auto) | Loadavg back-off threshold; 0 = 70% of cores |
| `gateFreeMemMb` | `2048` | Free-memory back-off threshold |
| `lowerProcessPriority` | `true` | QoS lowering |
| `menuBarMeetBin` | (empty = auto) | Explicit `meet` runner for the menu bar app; empty → `meet bin-path` auto-resolves |

</div>

Full details live in the [README](https://github.com/Dimasmagadan/meet#readme) and [AGENTS.md](https://github.com/Dimasmagadan/meet/blob/master/AGENTS.md).
<!-- /FEATURES:config-reference -->
