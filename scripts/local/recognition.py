"""CPU-only recognition. Models and TinyASR are installed separately by the operator."""
import base64
import ctypes as c
import gzip
import json
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort

ROOT = Path(sys.argv[1]).resolve(strict=True)
GROUPS = ("en-ru-uk", "hi-mr-ur", "ta-te-kn-ml", "gu-bn-pa-si-or-as", "bn")
FILES = {code: group for group in GROUPS for code in group.split("-")}

lib = c.CDLL(str(ROOT / "libtinyasr.so"))
ptr, size, string = c.c_void_p, c.c_size_t, c.c_char_p


def bind(name, result, *args):
    fn = getattr(lib, name)
    fn.argtypes = args
    fn.restype = result
    return fn


load = bind("tinyasr_load", ptr, string, size, string, size, string, size)
new = bind("tinyasr_file_new", ptr, ptr, string, c.c_uint32, string, size)
push = bind("tinyasr_file_push", None, ptr, ptr, size)
finish = bind("tinyasr_file_finish", None, ptr)
read = bind("tinyasr_file_next", string, ptr)
free = bind("tinyasr_file_free", None, ptr)
load_lid = bind("tinylid_load", ptr, string, size)
detect = bind("tinylid_detect", c.c_int32, ptr, ptr, size, string, string, size, ptr)


def asset(name):
    return gzip.decompress((ROOT / "models" / (name + ".gz")).read_bytes())


vad_bytes = asset("silero_vad.onnx")
options = ort.SessionOptions()
options.intra_op_num_threads = 1
vad = ort.InferenceSession(vad_bytes, options, providers=["CPUExecutionProvider"])
lid_bytes = asset("tinylid.bin")
lid = load_lid(lid_bytes, len(lid_bytes))
if not lid:
    raise ValueError("Invalid language detector")
models = {}
err = c.create_string_buffer(512)
for group in GROUPS:
    data = asset(group + ".tzf")
    models[group] = load(data, len(data), vad_bytes, len(vad_bytes), err, len(err))
    if not models[group]:
        raise ValueError("Invalid recognition model")
del data


def recognize(audio, lang):
    # The customer and Telugu owner are pinned. For auto, consider only owner languages.
    if lang == "auto":
        out, prob = c.create_string_buffer(32), c.c_float()
        if detect(lid, audio.ctypes.data, len(audio), b"en,te", out, len(out), c.byref(prob)) == 1:
            if out.value == b"te" and prob.value >= 0.8:
                lang = "te"
        if lang == "auto":
            lang = "en"
    recognizer = new(models[FILES[lang]], lang.encode(), 4, err, len(err))
    if not recognizer:
        raise ValueError("Unsupported language")
    try:
        push(recognizer, audio.ctypes.data, len(audio))
        finish(recognizer)
        words = []
        while block := read(recognizer):
            words.extend(word["text"] for word in json.loads(block))
        return {"type": "final", "text": " ".join(words).strip(), "language": lang + "-IN"}
    finally:
        free(recognizer)


class Stream:
    def __init__(self, lang):
        self.lang = "or" if lang == "od" else lang
        self.state = np.zeros((2, 1, 128), dtype=np.float32)
        self.context = np.zeros(64, dtype=np.float32)
        self.tail = np.zeros(0, dtype=np.float32)
        self.frames = []
        self.active = False
        self.quiet = 0

    def end(self):
        if not self.active:
            return []
        audio = np.concatenate(self.frames)
        self.frames.clear()
        self.active = False
        self.quiet = 0
        result = recognize(audio, self.lang)
        return [{"type": "speech_end"}, result if result["text"] else {"type": "error"}]

    def feed(self, raw):
        pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
        samples = np.concatenate([self.tail, pcm])
        events = []
        for at in range(0, len(samples) - 511, 512):
            frame = samples[at:at + 512]
            prob, self.state = vad.run(None, {
                "input": np.concatenate([self.context, frame])[None],
                "state": self.state, "sr": np.array(16000, dtype=np.int64),
            })
            self.context = frame[-64:].copy()
            self.frames.append(frame.copy())
            if not self.active:
                self.frames = self.frames[-11:]  # 320 ms before onset
                if prob.item() < 0.5:
                    continue
                events.append({"type": "speech_start"})
                self.active = True
            self.quiet = self.quiet + 1 if prob.item() < 0.35 else 0
            if self.quiet >= 20:  # 640 ms of silence
                events.extend(self.end())
            elif len(self.frames) >= 625:
                # Never turn an arbitrary mid-number cut into a final transcript.
                raise ValueError("Utterance exceeds 20 s")
        self.tail = samples[len(samples) // 512 * 512:].copy()
        return events


streams = {}


def handle(msg):
    if msg["op"] == "file":
        # A whole recording, already cut into pieces no longer than a turn on a call.
        audio = np.frombuffer(base64.b64decode(msg["pcm"], validate=True), dtype="<i2").astype(np.float32) / 32768
        if len(audio) > 20 * 16000:
            raise ValueError("Piece exceeds 20 s")
        return recognize(audio, "or" if msg["lang"] == "od" else msg["lang"])["text"]
    key = msg["stream"]
    if msg["op"] == "open":
        if key not in streams and len(streams) >= 8:
            raise ValueError("Too many streams")
        streams[key] = Stream(msg["lang"])
        return []
    if msg["op"] == "close":
        streams.pop(key, None)
        return []
    if msg["op"] == "flush":
        return streams[key].end()
    return streams[key].feed(base64.b64decode(msg["pcm"], validate=True))
