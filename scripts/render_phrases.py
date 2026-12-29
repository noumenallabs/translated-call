"""Offline generator for the fixed phrases supplied by render-phrases.ts."""
import json
from pathlib import Path
import sys

import numpy as np
from indic_tiny_tts import TinyTTSOnnx

model = Path(sys.argv[1]).resolve(strict=True)
tts = TinyTTSOnnx.from_pretrained(str(model), threads=1)
if tts.sample_rate != 24000:
    raise ValueError("Expected 24 kHz model")
for index, line in enumerate(json.load(sys.stdin)):
    samples = tts.synthesize(line["text"], voice=line["gender"], speed=line["pace"], seed=0)
    if not (2400 <= len(samples) <= 45 * tts.sample_rate and np.isfinite(samples).all()):
        raise ValueError(f"Invalid output for line {index}")
    (np.clip(samples, -1, 1) * 32767).astype("<i2").tofile(Path(sys.argv[2]) / str(index))
