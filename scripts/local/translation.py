"""English ↔ IndicTrans2. Local files only, with one inference thread pool per graph."""
import json
import os
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from IndicTransToolkit import IndicProcessor
from tokenizers import Tokenizer

LANG = dict(en="eng_Latn", te="tel_Telu", hi="hin_Deva", ta="tam_Taml",
            bn="ben_Beng", ml="mal_Mlym", od="ory_Orya", kn="kan_Knda",
            gu="guj_Gujr", pa="pan_Guru", mr="mar_Deva")
ROOT = Path(sys.argv[1]).resolve(strict=True)
options = ort.SessionOptions()
options.intra_op_num_threads = max(1, min(8, int(os.environ.get("ONNX_THREADS", "2"))))
options.add_session_config_entry("session.intra_op.allow_spinning", "0")


class Model:
    def __init__(self, folder):
        self.source = Tokenizer.from_file(str(folder / "tokenizer_src.json"))
        self.target = Tokenizer.from_file(str(folder / "tokenizer_tgt.json"))
        self.meta = json.loads((folder / "tokenizer_meta.json").read_text())
        self.encoder, self.decoder, self.step = [
            ort.InferenceSession(str(folder / (name + ".onnx")), options, providers=["CPUExecutionProvider"])
            for name in ("encoder_model", "decoder_model", "decoder_with_past_model")
        ]

    def translate(self, text, src, dst):
        # Fresh placeholder state for each sentence, including after an exception.
        ip = IndicProcessor(inference=True)
        line, = ip.preprocess_batch([text], src_lang=LANG[src], tgt_lang=LANG[dst])
        tokens = self.source.encode(line)
        if len(tokens.ids) > 192 or any(i >= self.meta["src_dict_size"] for i in tokens.ids):
            raise ValueError("Unsupported input")
        mask = np.array([tokens.attention_mask], dtype=np.int64)
        hidden, = self.encoder.run(["last_hidden_state"], {
            "input_ids": np.array([tokens.ids], dtype=np.int64), "attention_mask": mask,
        })
        feed = {"encoder_attention_mask": mask, "encoder_hidden_states": hidden}
        graph = self.decoder
        token = 2
        ids = []
        for _ in range(96):
            feed["input_ids"] = np.array([[token]], dtype=np.int64)
            values = graph.run(None, feed)
            token = int(values[0][0, -1].argmax())
            if token == 2:
                raw = self.target.decode(ids, skip_special_tokens=True)
                return ip.postprocess_batch([raw], lang=LANG[dst])[0]
            if token == self.meta["unk_id"] or token >= self.meta["tgt_dict_size"]:
                raise ValueError("Invalid token")
            ids.append(token)
            if len(ids) >= 12 and ids[-4:] == ids[-8:-4] == ids[-12:-8]:
                raise ValueError("Repetition")
            if graph is self.decoder:
                feed.pop("encoder_hidden_states")
            for desc, value in zip(graph.get_outputs()[1:], values[1:]):
                feed[desc.name.replace("present", "past_key_values")] = value
            graph = self.step
        raise ValueError("Incomplete sentence")


forward, reverse = Model(ROOT / "en-indic"), Model(ROOT / "indic-en")


def handle(msg):
    src, dst = msg["src"], msg["dst"]
    if (src == "en") == (dst == "en"):
        raise ValueError("Invalid route")
    return (forward if src == "en" else reverse).translate(msg["text"], src, dst)
