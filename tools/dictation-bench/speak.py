"""Makes the recordings of recordings.tsv with Piper (https://github.com/OHF-Voice/piper1-gpl) and voices that allow their recordings to be
passed on, which those of the operating systems do not. The README names each voice, its licence and what it was trained on. The result is
in the repository: a voice speaks a little differently each time, and the benchmark has to compare the same recordings.

Usage: python3 speak.py <folder of the voices> [name...]        (needs `piper-tts[ja,zh]` 1.7 or newer, and ffmpeg)
       Downloads the voices it needs into the folder, each checked against VOICES. Without names it makes every recording that is not there.
"""

import csv
import hashlib
import os
import subprocess
import sys
import urllib.request
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
RECORDINGS = os.path.join(HERE, "recordings")
SOURCE = "https://huggingface.co/rhasspy/piper-voices/resolve/b35e8d70c72a6e090b48d2886a80bce91d8a9593"
# Language: the voice in SOURCE, and the SHA-256 of its model and its settings.
VOICES = {
    "en": (
        "en/en_US/ljspeech/medium/en_US-ljspeech-medium",
        "6f52a751e2349abe7a76735eb09dc1875298c77ea2342ffd2fef79ff81b87f22",
        "141d612cc0a95ed7efc1ca936b845c2364967f2e9217c5dbfcf69fc4d6c65860",
    ),
    "de": (
        "de/de_DE/kerstin/medium/de_DE-kerstin-medium",
        "c56d70475fb99248a20e60dafbcd107475e60d7e01deec18ba65201d288d015d",
        "cf620f4fa16400f7e49d16b08fda3979d50f12d245870c0657e3b2e7ebf05081",
    ),
    "es": (
        "es/es_ES/davefx/medium/es_ES-davefx-medium",
        "d2c9224e122321aac3c33343957fff4d0f465226cb74c66b0f520ca3f8c0dd07",
        "7d82d069eccca0f87963bd23c33166fe1ef6d24a6b231543931bfe692397f256",
    ),
    "fr": (
        "fr/fr_FR/siwis/medium/fr_FR-siwis-medium",
        "b1d946fd68d0347155fa59bce0a018924abbef3c1561181db45ca463d83963ef",
        "3b3efdbcdcae930c40d8255527170ec5c87bf05e510b67f53d75fd028df40f43",
    ),
    "it": (
        "it/it_IT/paola/medium/it_IT-paola-medium",
        "f9b8658aa8c01f8280aa88488f6e7643a639b6225a81514c40440a01f6364a20",
        "10e46e8534dd2d4051f1534ba6542f189f854454acea44a6d45ff464a83260fa",
    ),
    "pl": (
        "pl/pl_PL/gosia/medium/pl_PL-gosia-medium",
        "d322ded1f1daffeab41bbacd43d6f62ac83a4a5d4d63a297aa39f345f506b358",
        "f0cc2f4f53d60274a79bf6ec9d8d17c02e188ae3c7cc170f6d308a97526c351b",
    ),
    "pt": (
        "pt/pt_BR/faber/medium/pt_BR-faber-medium",
        "75e913eb463db0b6ac7ddf68d3e4c9ac19ace36dc3b710a81039b448352b8ffc",
        "6b6801319e5a70aa4d75c63343515f55d1cd671ecd1ac511586bc16216812261",
    ),
    "ja": (
        "ja/ja_JP/kokoro/medium/ja_JP-kokoro-medium",
        "7212b8a3da662970fe3780f76b9c7a3e385a329914140a5c7102eee6a1c35742",
        "c4ba02362ef8b2dd13ce5b61faefa8c944a9a7fa9eef0d0f0302b242ee836e11",
    ),
    "zh": (
        "zh/zh_CN/chaowen/medium/zh_CN-chaowen-medium",
        "83a5268616ad0aa2d3e2b67158824b5e23b24e0973473ce28859c059457b824e",
        "48477042ba5f07dc1f10ac535a25f21bb6a0f9c40581d2f6d0ce5f51a1d347a6",
    ),
}


def fetch(path, sha256, folder):
    target = os.path.join(folder, os.path.basename(path))
    if not os.path.exists(target):
        with urllib.request.urlopen(f"{SOURCE}/{path}", timeout=120) as response, open(target, "wb") as out:
            out.write(response.read())
    with open(target, "rb") as data:
        if hashlib.sha256(data.read()).hexdigest() != sha256:
            sys.exit(f"{target} is not the pinned voice")
    return target


def main():
    from piper_tts import PiperVoice, SynthesisConfig

    folder, *names = sys.argv[1:]
    folder = os.path.abspath(folder)
    os.makedirs(RECORDINGS, exist_ok=True)
    # The Chinese voice puts the dictionary it downloads where it is run.
    os.chdir(folder)
    loaded = {}
    with open(os.path.join(HERE, "recordings.tsv"), encoding="utf-8") as lines:
        rows = list(csv.reader(lines, delimiter="\t", quoting=csv.QUOTE_NONE))
    for name, language, length, text in rows:
        target = os.path.join(RECORDINGS, f"{name}.opus")
        if name not in names if names else os.path.exists(target):
            continue
        if language not in loaded:
            path, model, settings = VOICES[language]
            fetch(f"{path}.onnx.json", settings, folder)
            loaded[language] = PiperVoice.load(fetch(f"{path}.onnx", model, folder))
        raw = os.path.join(folder, "raw.wav")
        with wave.open(raw, "wb") as out:
            loaded[language].synthesize_wav(text, out, syn_config=SynthesisConfig(length_scale=float(length)))
        subprocess.run(
            ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", raw, "-ac", "1", "-c:a", "libopus", "-b:a", "32k", "-map_metadata", "-1", "-fflags", "+bitexact", target],
            check=True,
        )


if __name__ == "__main__":
    main()
