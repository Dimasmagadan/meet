"""Prepare 30-second gate-only samples from the first twelve MUSAN FreeSound noise files."""

import argparse
import json
import subprocess
from pathlib import Path


def main(input_dir, output_dir):
    output_dir.mkdir()
    samples = []
    for index in range(12):
        stem = f"noise-free-sound-{index:04d}"
        audio = stem + ".wav"
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-v", "error", "-i", str(input_dir / audio),
                "-af", "apad", "-t", "30", "-ar", "16000", "-ac", "1",
                "-fflags", "+bitexact", str(output_dir / audio),
            ],
            check=True,
        )
        for source in ("mic", "sys"):
            samples.append({
                "id": f"{stem}-{source}", "audio": audio, "gateSource": source,
                "reference": {"segments": []},
            })
    recipe = {"systems": {}, "samples": samples}
    path = output_dir / "recipe.json"
    path.write_text(json.dumps(recipe, indent=2) + "\n", encoding="utf-8")
    print(path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    args = parser.parse_args()
    main(args.input_dir, args.output_dir)
