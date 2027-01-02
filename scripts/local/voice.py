"""The free voices (indic-tiny-tts, ONNX). Local files only."""
import base64
from pathlib import Path
import sys

import numpy as np

ROOT = Path(sys.argv[1]).resolve(strict=True) / "tts"
sys.path.append(str(ROOT / "runtime"))
from indic_tiny_tts.export.onnx_infer import TinyTTSOnnx  # noqa: E402

voices = {}


def handle(msg):
    lang = msg["lang"]
    if not lang.isalpha():
        raise ValueError("Unknown language")
    if lang not in voices:
        voices[lang] = TinyTTSOnnx(ROOT / lang, threads=2)
    tts = voices[lang]
    wave = tts.synthesize(msg["text"], voice=msg["voice"], seed=1)
    pcm = (np.clip(wave, -1, 1) * 32767).astype("<i2").tobytes()
    return {"rate": tts.sample_rate, "pcm": base64.b64encode(pcm).decode("ascii")}
