"""Download the free voices for voice messages, about 90 MB a language. Run only during setup, never on a call."""
import hashlib
from pathlib import Path
import shutil
import sys
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / "cache" / "hybrid" / "tts"
NAMES = dict(en="english", hi="hindi", ta="tamil", te="telugu", kn="kannada", ml="malayalam",
             mr="marathi", bn="bengali", gu="gujarati", pa="punjabi", od="odia")
REVISIONS = dict(
    en="c2b1dd7607a2198483a7373a4d861e6663cc1c7c", hi="0ec944736087f6815201c3efc6403e58b24ae091",
    ta="17681b67fe591d4594a9d2da2efe116ce49575fd", te="135ea08dcf0ecae4c6df164598e9cc1d3091fbc4",
    kn="94eeabb26d06168ea4c9a0e5fe0b0cefa7a65bfa", ml="4a95a196354826c52729065d46da2fa3d4d1dd31",
    mr="350f922dbd6b0b6d4f54cbc26e804ce7f24bca6d", bn="7e1ca2947179f676e964de3dc9ff484c6948f71a",
    gu="95992eb98bdf0c1c173752f26783410747a9e724", pa="0a5769ef4ff9ec823cd64ba6b216bd6c8f3c4ca3",
    od="e1791a9da17c5f9c53128823b1b3d2b4046525bf",
)
# The owner's two languages and the customer languages tried by ear.
DEFAULT = ["en", "te", "hi", "ta", "kn"]


def matches(path, digest):
    if not path.is_file():
        return False
    with path.open("rb") as inp:
        return hashlib.file_digest(inp, "sha256").hexdigest() == digest


def opened(url):
    """Hugging Face refuses many quick downloads for a while: waits and asks again."""
    for wait in (30, 60, 120, 240):
        try:
            return urllib.request.urlopen(url, timeout=120)
        except urllib.error.HTTPError as error:
            if error.code != 429:
                raise
            print("Told to slow down. Waiting", wait, "seconds.", flush=True)
            time.sleep(wait)
    return urllib.request.urlopen(url, timeout=120)


def install(codes):
    for line in (HERE / "voices.sha256").read_text().splitlines():
        digest, name = line.split()
        folder, filename = name.split("/", 1)
        # One copy of the code that runs the voices serves every language. It comes with the Hindi one.
        code = "hi" if folder == "runtime" else folder
        if folder != "runtime" and folder not in codes:
            continue
        path = ROOT / name
        if matches(path, digest):
            continue
        url = f"https://huggingface.co/sulabhkatiyar/indic-tiny-tts-{NAMES[code]}/resolve/{REVISIONS[code]}/{filename}"
        print("Fetching", name, flush=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(path.name + ".part")
        with opened(url) as response, temp.open("wb") as output:
            shutil.copyfileobj(response, output)
        if not matches(temp, digest):
            temp.unlink()
            raise ValueError("Checksum mismatch for " + name)
        temp.replace(path)


if __name__ == "__main__":
    codes = sys.argv[1:] or DEFAULT
    unknown = [code for code in codes if code not in NAMES]
    if unknown:
        raise SystemExit("Unknown language: " + ", ".join(unknown) + ". Choose from " + " ".join(NAMES))
    install(codes)
    print("Voices ready:", " ".join(codes))
