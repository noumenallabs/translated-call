"""Install public model files in the local cache. Run only during setup, never on a call."""
import hashlib
from pathlib import Path
import shutil
import subprocess
import urllib.request

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1] / "cache" / "hybrid"
PREBUILT = HERE.parents[1] / "cache" / "prebuilt" / "libtinyasr.so"
ASR = "https://raw.githubusercontent.com/dkaraush/tinyasr/8bdecc4d2bdd3eb53f3c7961372f8b102ea86dd0/"
REVISIONS = {
    "en-indic": "1eaa43a3fb76f382f1b22c76e56f6ab4926ad68b",
    "indic-en": "a7ecdc0ba73148c6e1d051ca372332471d8aff4f",
}


def matches(path, digest):
    if not path.is_file():
        return False
    with path.open("rb") as inp:
        return hashlib.file_digest(inp, "sha256").hexdigest() == digest


def install(manifest):
    for line in (HERE / manifest).read_text().splitlines():
        digest, name = line.split()
        folder, filename = name.split("/", 1)
        path = ROOT / name
        if matches(path, digest):
            continue
        if folder in REVISIONS:
            url = (f"https://huggingface.co/hari31416/indictrans2-{folder}-dist-200M-ONNX-int8/"
                   f"resolve/{REVISIONS[folder]}/{filename}")
        else:
            url = ASR + name
        print("Fetching", name, flush=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(path.name + ".part")
        with urllib.request.urlopen(url, timeout=120) as response, temp.open("wb") as output:
            shutil.copyfileobj(response, output)
        if not matches(temp, digest):
            temp.unlink()
            raise ValueError("Checksum mismatch for " + name)
        temp.replace(path)


if __name__ == "__main__":
    if PREBUILT.is_file():
        ROOT.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PREBUILT, ROOT / "libtinyasr.so")
    else:
        install("source.sha256")
        subprocess.run(["rustc", "--edition=2024", "--crate-type=cdylib", "-C", "opt-level=3",
                        "-C", "panic=abort", "--cfg", 'feature="std"', "--cfg", 'feature="c-api"',
                        "src/lib.rs", "-o", "libtinyasr.so"], cwd=ROOT, check=True)
    install("assets.sha256")
