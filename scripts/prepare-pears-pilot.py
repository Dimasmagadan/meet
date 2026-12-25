"""Build the Russian Pear Chats pilot recipe from local audio and TextGrids."""

import argparse
import json
import re
import subprocess
import wave
from pathlib import Path


DIALOGUE_START = {"04": 600, "22": 600, "23": 390}
SPEAKERS = "NCR"
WINDOW_SECONDS = 30
INTERVAL = re.compile(
    r'intervals \[\d+\]:\s*xmin = ([\d.]+)\s*xmax = ([\d.]+)\s*text = "((?:[^"]|"")*)"'
)


def read_intervals(path):
    data = path.read_bytes()
    encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
    text = data.decode(encoding)
    tiers = re.split(r"^\s*item \[\d+\]:", text, flags=re.MULTILINE)
    return {
        re.search(r'name = "(.*?)"', tier)[1]: [
            (float(start), float(end), label) for start, end, label in INTERVAL.findall(tier)
        ]
        for tier in tiers[1:]
    }


def speech_turns(path, speaker):
    tiers = read_intervals(path)
    words = [
        (start, end, re.sub(r'[<>="]', "", label))
        for start, end, label in tiers["Words"]
        if re.search(r"\w", label) and not label.startswith(("(", "{"))
        and label != "<в=>"
    ]
    for start, end, label in tiers["EDU"]:
        if not re.match(r"[NCR]-v[EF]", label):
            continue
        matching = [word for word in words if start <= (word[0] + word[1]) / 2 < end]
        yield start, end, speaker, matching


def make_sample(input_dir, output_dir, session, start, turns):
    end = start + WINDOW_SECONDS
    sample_id = f"pears{session}-{start:03d}"
    audio = f"{sample_id}.wav"
    segments, utterances = [], []
    for first, last, speaker, words in turns:
        first, last = max(start, first), min(end, last)
        if first >= last:
            continue
        segments.append({"start": first - start, "end": last - start, "speaker": speaker})
        text = " ".join(word for a, b, word in words if start <= (a + b) / 2 < end)
        if text:
            utterances.append({"text": text, "speaker": speaker})

    inputs = []
    for speaker in SPEAKERS:
        excerpt = input_dir / f"Pears{session}{speaker}-{start:03d}.wav"
        source = excerpt if excerpt.is_file() else input_dir / f"Pears{session}{speaker}-au.wav"
        seek = 0 if source == excerpt else start
        with wave.open(str(source)) as channel:
            if channel.getnframes() < (seek + WINDOW_SECONDS) * channel.getframerate():
                raise ValueError(f"{source}: audio is too short for {sample_id}")
        inputs.extend(["-ss", str(seek), "-i", str(source)])
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", *inputs,
            "-t", str(WINDOW_SECONDS), "-filter_complex", "amix=inputs=3",
            "-ar", "16000", "-ac", "1", "-fflags", "+bitexact", str(output_dir / audio),
        ],
        check=True,
    )
    with wave.open(str(output_dir / audio)) as converted:
        if converted.getnframes() != WINDOW_SECONDS * converted.getframerate():
            raise ValueError(f"{sample_id}: expected {WINDOW_SECONDS} seconds of audio")
    return {
        "id": sample_id, "group": session, "audio": audio, "gateSource": "sys",
        "reference": {"segments": segments, "utterances": utterances},
    }


def main(input_dir, output_dir, sessions):
    output_dir.mkdir()
    samples = []
    for session in sessions:
        turns = sorted(
            (
                turn
                for speaker in SPEAKERS
                for turn in speech_turns(input_dir / f"pears{session}{speaker}-voc.TextGrid", speaker)
            ),
            key=lambda turn: turn[0],
        )
        for start in (0, 30, 60, DIALOGUE_START[session]):
            samples.append(make_sample(input_dir, output_dir, session, start, turns))

    model_dir = Path.home() / ".meet/models"
    medium = {"engine": "whisper", "model": str(model_dir / "ggml-medium.bin")}
    systems = {
        "medium": {**medium, "diarizer": "online"},
        "mediumVbx": {**medium, "diarizer": "vbx"},
        "turbo": {"engine": "whisper", "model": str(model_dir / "ggml-large-v3-turbo-q5_0.bin")},
        "parakeet": {"engine": "parakeet"},
    }
    recipe = {"language": "ru", "samples": samples, "systems": systems}
    path = output_dir / "recipe.json"
    path.write_text(json.dumps(recipe, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--session", action="append", choices=DIALOGUE_START)
    args = parser.parse_args()
    main(args.input_dir, args.output_dir, args.session or DIALOGUE_START)
