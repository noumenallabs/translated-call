"""Offline CPU timing probe. Requires a local voxcpm2-cli and both model files."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import threading
import time
import wave


def probe(args, lang, text):
    with tempfile.TemporaryDirectory() as directory:
        out = Path(directory) / "sample.wav"
        command = [args.cli, "--cpu", "--stream", "--seed", "42", "--timesteps", "10",
                   "-t", text, "-o", out, args.base, args.acoustic]
        start = time.monotonic()
        first = None
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              env={"PATH": os.defpath, "OMP_NUM_THREADS": "4"}) as proc:
            timer = threading.Timer(args.timeout, proc.kill)
            timer.start()
            try:
                for line in proc.stdout:
                    if first is None and re.search(rb"Chunk: [1-9]\d* samples", line):
                        first = time.monotonic() - start
                code = proc.wait()
            finally:
                timer.cancel()
        elapsed = time.monotonic() - start
        result = dict(language=lang, first_chunk_s=first, wall_s=elapsed, exit_code=code)
        if code == 0:
            with wave.open(str(out), "rb") as audio:
                duration = audio.getnframes() / audio.getframerate()
                if not duration or first is None:
                    raise RuntimeError("No streaming audio measured")
                result.update(audio_s=duration, sample_rate=audio.getframerate(), cold_rtf=elapsed / duration)
        print(json.dumps(result), flush=True)
        return code == 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cli", "base", "acoustic"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--timeout", type=int, default=120, help="seconds per phrase")
    args = parser.parse_args()
    ok = probe(args, "en", "The price is five hundred rupees.")
    ok &= probe(args, "hi", "कीमत पाँच सौ रुपये है।")
    raise SystemExit(0 if ok else 1)
