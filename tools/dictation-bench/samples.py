"""Prepares the recordings of the benchmark in one folder, all as 16 kHz mono 16-bit WAV, with an index both recognisers are scored by.

    ours     prompts of a person at work, read by synthetic voices (recordings/, made by speak.py from recordings.tsv)
    fast     a sentence full of product names, read fast
    numbers  phone numbers, amounts, dates, times, versions, serial numbers and spelled letters
    short    one or two words: "Stop.", which an engine can leave out whole
    gaps     two to five sentences, one of them quiet or fast so that the engine can leave it out, with the same words before and after it
             and amounts beside it: what a check for left-out speech can get wrong
    fleurs   30 clips of real people per language: the first of FLEURS's test set with a sentence of their own (fleurs.tsv)
    amounts  other clips of FLEURS, with round thousands in them (fleurs-amounts.tsv)
    timing   clips of 10 s and 11 s, one minute and ten minutes

FLEURS (Conneau et al., 2022, https://arxiv.org/abs/2205.12446) is licensed under CC BY 4.0. Its clips are fetched and not kept in the
repository: they are 150 MB. Each is checked against its SHA-256 in the two lists, taken at REVISION.

Usage: python3 -I samples.py <folder>        (needs ffmpeg)
"""

import array
import hashlib
import itertools
import json
import os
import random
import subprocess
import sys
import tarfile
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
RATE = 16_000
REVISION = "70bb2e84b976b7e960aa89f1c648e09c59f894dd"
FLEURS = f"https://huggingface.co/datasets/google/fleurs/resolve/{REVISION}/data"
JFK = "https://raw.githubusercontent.com/ggml-org/whisper.cpp/d1be6fde11ac6e0407606b4e42fe72d34add8037/samples/jfk.wav"
JFK_SHA256 = "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e"
JFK_TEXT = "And so, my fellow Americans, ask not what your country can do for you, ask what you can do for your country."
# Recordings with a quiet or fast sentence, per language.
GAPS = 30
# Sentences that belong beside each other: the second begins with a word the first ends with, or has the same words in it.
PAIRS = {1: 2, 3: 4, 5: 6, 7: 8}
ATTEMPTS = 3
TIMEOUT_S = 60


def rows(name):
    with open(os.path.join(HERE, name), encoding="utf-8") as lines:
        return [line.rstrip("\n").split("\t") for line in lines if line.strip()]


def check(name, data, expected):
    actual = hashlib.sha256(data).hexdigest()
    if actual != expected:
        sys.exit(f"{name}: SHA-256 is {actual}, expected {expected}")
    return data


def write(path, samples):
    with wave.open(path, "wb") as out:
        out.setnchannels(1)
        out.setsampwidth(2)
        out.setframerate(RATE)
        out.writeframes(samples.tobytes())


def read(path):
    with wave.open(path, "rb") as clip:
        return array.array("h", clip.readframes(clip.getnframes()))


def from_float_wav(data):
    """FLEURS's own format: 16 kHz mono, 32-bit float."""
    at = 12
    while data[at : at + 4] != b"data":
        at += 8 + int.from_bytes(data[at + 4 : at + 8], "little")
    size = int.from_bytes(data[at + 4 : at + 8], "little")
    samples = array.array("f", data[at + 8 : at + 8 + size])
    return array.array("h", (max(-32768, min(32767, round(sample * 32768))) for sample in samples))


def fetch_language(config, wanted, folder):
    """Reads the test set's archive as far as the last clip we take. wanted: per clip its SHA-256 and the files it becomes."""
    left = dict(wanted)
    with urllib.request.urlopen(f"{FLEURS}/{config}/audio/test.tar.gz", timeout=TIMEOUT_S) as response:
        with tarfile.open(fileobj=response, mode="r|gz") as archive:
            for member in archive:
                name = os.path.basename(member.name)
                if name in left:
                    sha256, files = left.pop(name)
                    samples = from_float_wav(check(name, archive.extractfile(member).read(), sha256))
                    for file in files:
                        write(os.path.join(folder, file), samples)
                if not left:
                    return
    sys.exit(f"not in the {config} test set: {', '.join(left)}")


def with_retries(work, *args):
    for attempt in range(1, ATTEMPTS + 1):
        try:
            return work(*args)
        except (OSError, tarfile.TarError):
            if attempt == ATTEMPTS:
                raise


def decode(source, target, effect="anull"):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", source, "-af", effect, "-ar", str(RATE), "-ac", "1", "-c:a", "pcm_s16le", "-map_metadata", "-1", "-fflags", "+bitexact", target], check=True, timeout=60)


def join_until(seconds, clips, folder, target):
    """The clips one after the other, half a second apart and from the first again, as long as one fits; then silence."""
    pause = array.array("h", bytes(RATE))
    samples, texts = array.array("h"), []
    skipped = 0
    for clip in itertools.cycle(clips):
        audio = read(os.path.join(folder, clip["file"])) + pause
        if len(samples) + len(audio) <= seconds * RATE:
            samples.extend(audio)
            texts.append(clip["text"])
            skipped = 0
        else:
            skipped += 1
        if skipped == len(clips):
            break
    samples.extend(array.array("h", bytes(2 * (seconds * RATE - len(samples)))))
    write(os.path.join(folder, target), samples)
    return " ".join(texts)


def with_gaps(folder, count):
    """The set `gaps`: the same recordings for the same count."""
    sentences = {}
    for name, language, _length, text in rows("recordings.tsv"):
        if name.startswith("sentence-"):
            source = os.path.join(HERE, "recordings", f"{name}.opus")
            plain, fast = (os.path.join(folder, f"{name}{kind}.wav") for kind in ("", "-fast"))
            sentences.setdefault(language, []).append((text, plain, fast, source))
    with ThreadPoolExecutor(8) as pool:
        for all_of_one in sentences.values():
            list(pool.map(lambda one: (decode(one[3], one[1]), decode(one[3], one[2], "atempo=1.7")), all_of_one))
    out = []
    for language, of in sentences.items():
        chance = random.Random(language)
        audio = {path: read(path) for one in of for path in one[1:3]}
        for number in range(count):
            order = chance.sample(range(1, 9), chance.randint(2, 5))
            first = chance.choice(list(PAIRS))
            # One pair stays together, in its order.
            order = [one for one in order if one not in (first, PAIRS[first])][:3]
            at = chance.randint(0, len(order))
            order[at:at] = [first, PAIRS[first]]
            changed = chance.randrange(len(order))
            quiet = chance.random() < 0.7
            level = chance.uniform(0.02, 0.2)
            samples = array.array("h", bytes(2 * int(chance.uniform(0, 0.4) * RATE)))
            for place, one in enumerate(order):
                _text, plain, fast, _source = of[one - 1]
                if place != changed:
                    samples.extend(audio[plain])
                elif quiet:
                    samples.extend(array.array("h", (int(sample * level) for sample in audio[plain])))
                else:
                    samples.extend(audio[fast])
                samples.extend(array.array("h", bytes(2 * int(chance.uniform(0.1, 0.7) * RATE))))
            file = f"gaps-{language}-{number:03d}.wav"
            write(os.path.join(folder, file), samples)
            joint = "" if language in ("ja", "zh") else " "
            out.append({"set": "gaps", "file": file, "language": language, "text": joint.join(of[one - 1][0] for one in order), "changed": changed})
    return out


def main():
    folder = sys.argv[1]
    os.makedirs(folder, exist_ok=True)
    index = []

    for name, language, _length, text in rows("recordings.tsv"):
        if not name.startswith("sentence-"):
            decode(os.path.join(HERE, "recordings", f"{name}.opus"), os.path.join(folder, f"{name}.wav"))
            index.append({"set": name.split("-")[0], "file": f"{name}.wav", "language": language, "text": text})
    next(clip for clip in index if clip["set"] == "timing")["length"] = "10s"
    # The control is ten seconds exactly.
    ten = os.path.join(folder, "timing-10s.wav")
    write(ten, (read(ten) + array.array("h", bytes(20 * RATE)))[: 10 * RATE])
    index += with_gaps(folder, GAPS)

    wanted = {}
    for name, list_name in (("fleurs", "fleurs.tsv"), ("amounts", "fleurs-amounts.tsv")):
        count = {}
        for language, config, clip, sha256, text, *amounts in rows(list_name):
            number = count[language] = count.get(language, -1) + 1
            file = f"{name}-{language}-{number:02d}.wav"
            wanted.setdefault(config, {}).setdefault(clip, (sha256, []))[1].append(file)
            spoken = {"amounts": [int(amount) for amount in amounts[0].split()]} if amounts else {}
            index.append({"set": name, "file": file, "language": language, "number": number, "text": text, **spoken})
    with ThreadPoolExecutor(len(wanted)) as pool:
        list(pool.map(lambda config: with_retries(fetch_language, config, wanted[config], folder), wanted))

    with urllib.request.urlopen(JFK, timeout=TIMEOUT_S) as response, open(os.path.join(folder, "timing-11s.wav"), "wb") as out:
        out.write(check("jfk.wav", response.read(), JFK_SHA256))
    english = [clip for clip in index if clip["set"] == "fleurs" and clip["language"] == "en"]
    timing = {"11s": JFK_TEXT, "1min": join_until(60, english, folder, "timing-1min.wav"), "10min": join_until(600, english, folder, "timing-10min.wav")}
    index.extend({"set": "timing", "file": f"timing-{name}.wav", "language": "en", "length": name, "text": text} for name, text in timing.items())

    with open(os.path.join(folder, "index.json"), "w", encoding="utf-8") as out:
        json.dump(index, out, ensure_ascii=False, indent=1)
    print(f"{len(index)} recordings in {folder}")


if __name__ == "__main__":
    main()
