"""Benchmark of the on-device speech recognisers: size, time, peak memory and accuracy (word error rate, or character error rate for ja/zh)
of whisper.cpp models and of the tinyasr helper (packages/dictation-tinyasr), scored by the same code on the same recordings.

Usage: python3 -I bench.py --samples <folder of samples.py> --out <result.json> --platform <name>
           [--whisper <whisper-cli> --whisper-models <folder> [--model small]...]
           [--tinyasr <neore-tinyasr> --tinyasr-models <folder>]
           [--whisper-clips <FLEURS clips per language for whisper; it needs seconds for each>]
"""

import argparse
import json
import os
import platform
import signal
import re
import subprocess
import sys
import threading
import time
import unicodedata

# A recogniser that hangs must not hold the whole job until its timeout and lose every result.
CLIP_TIMEOUT_S = 900

CHAR_LANGS = {"ja", "zh"}


def normalise(text, lang):
    text = unicodedata.normalize("NFKC", text).lower()
    text = re.sub(r"[^\w\s]", " ", text)
    if lang in CHAR_LANGS:
        return [c for c in text if not c.isspace()]
    return text.split()


def edit_distance(ref, hyp):
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i] + [0] * len(hyp)
        for j, h in enumerate(hyp, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h))
        prev = cur
    return prev[-1]


def _run_measured_windows(cmd, stdin):
    import psutil  # Windows has no /usr/bin/time; the workflow installs psutil there.

    start = time.monotonic()
    proc = psutil.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    # Drain both pipes while sampling, or a chatty recogniser blocks on a full pipe and never exits.
    output = {}
    reader = threading.Thread(target=lambda: output.update(zip(("out", "err"), proc.communicate(stdin))))
    reader.start()
    peak = cpu = 0.0

    def sample():
        nonlocal peak, cpu
        try:
            peak = max(peak, proc.memory_info().peak_wset / 1048576)
            times = proc.cpu_times()
            cpu = max(cpu, times.user + times.system)
        except psutil.Error:
            pass

    while proc.poll() is None:
        if time.monotonic() - start > CLIP_TIMEOUT_S:
            proc.kill()
            proc.wait()
            break
        sample()
        time.sleep(0.02)
    # The exited process's handle stays open until it is reaped, so one last sample still counts its final work.
    sample()
    reader.join()
    return (output.get("out") or b"").decode("utf-8", "replace"), time.monotonic() - start, peak, cpu, proc.returncode


def peak_rss_and_cpu(cmd, stdin=b""):
    """Runs cmd under /usr/bin/time; returns (stdout, wall seconds, peak RSS MiB, cpu seconds, exit code)."""
    if platform.system() == "Windows":
        return _run_measured_windows(cmd, stdin)
    is_mac = platform.system() == "Darwin"
    timer = ["/usr/bin/time", "-l"] if is_mac else ["/usr/bin/time", "-v"]
    start = time.monotonic()
    # Its own process group, so a timeout ends the recogniser too and not only /usr/bin/time,
    # whose orphaned child would keep the pipes open.
    proc = subprocess.Popen(timer + cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
    try:
        out, err = proc.communicate(stdin, timeout=CLIP_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.communicate()
        return "", time.monotonic() - start, None, None, -1
    wall = time.monotonic() - start
    err = err.decode("utf-8", "replace")
    rss = cpu = None
    if is_mac:
        m = re.search(r"(\d+)\s+maximum resident set size", err)
        rss = int(m.group(1)) / 1048576 if m else None
        u = re.search(r"([\d.]+)\s+user", err)
        s = re.search(r"([\d.]+)\s+sys", err)
        cpu = float(u.group(1)) + float(s.group(1)) if u and s else None
    else:
        m = re.search(r"Maximum resident set size \(kbytes\): (\d+)", err)
        rss = int(m.group(1)) / 1024 if m else None
        u = re.search(r"User time \(seconds\): ([\d.]+)", err)
        s = re.search(r"System time \(seconds\): ([\d.]+)", err)
        cpu = float(u.group(1)) + float(s.group(1)) if u and s else None
    return out.decode("utf-8", "replace"), wall, rss, cpu, proc.returncode


# Extra whisper.cpp flags for one platform, e.g. `-ng` (no GPU) where the GPU backend is virtual.
WHISPER_ARGS = os.environ.get("WHISPER_ARGS", "").split()
# What the helper's engine reads to act as on an older x64 processor (it looks at the processor itself otherwise). `tests/helper.rs` fails when
# the engine no longer reads it.
OLDER_X64 = ("TINYASR_X86", ("avx", "sse2"))
UPSTREAM = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "dictation-tinyasr", "upstream.json")
TIMING_RUNS = 3
# The ten-minute recording is skipped when the one-minute one says it would take longer than this.
LONG_LIMIT_S = 600

# What multiplies the digits before it: "30 mil", "10 tysięcy", "33万".
SCALES = {**dict.fromkeys(("mil", "mila", "mille", "thousand", "tausend", "千"), 1000), "万": 10_000, "萬": 10_000}
AMOUNT = re.compile(r"(\d+(?:[.,' ]\d{3}(?!\d))*)(?:[.,](\d+))?(?: ?([千万萬]|(?:mila|mille|mil|thousand|tausend|tys\w*|(?:milli?o|milló|milh)\w*)(?!\w)))?")
# The amounts of fleurs-amounts.tsv as a recogniser can write them in words, which is right too.
IN_WORDS = {
    1000: "one thousand|a thousand|(?:ein)?tausend|mil|mille|tysiąc|tysiąca|tysięcznego",
    6000: "six thousand|sechstausend\\w*|seis mil|six mille|seimila|sześć tysięcy|sześciu tysięcy",
    10_000: "ten thousand|zehntausend\\w*|diez mil|dix mille|diecimila|dieci mila|dziesięć tysięcy|dziesięciu tysięcy|dez mil",
    30_000: "thirty thousand|dreißigtausend|treinta mil|trente mille|trentamila|trzydzieści tysięcy|trinta mil",
    40_000: "forty thousand|vierzigtausend|cuarenta mil|quarante mille|quarantamila|czterdzieści tysięcy|quarenta mil",
    1_000_000: "(?:one|eine|un|um|jeden)? ?(?:milli?on|millón|milion|milione|milhão)",
    800_000: "eight hundred thousand|achthunderttausend|ochocientos mil|huit cent mille|ottocentomila|osiemset tysięcy|oitocentos mil",
}


def scale_of(word):
    if word.startswith("mil") and word not in SCALES:
        return 1_000_000
    return 1000 if word.startswith("tys") else SCALES.get(word, 1)


def amounts_in(text):
    """The whole amounts written in a text, as numbers."""
    text = re.sub(r"\s", " ", unicodedata.normalize("NFKC", text).lower())
    found = [amount for amount, words in IN_WORDS.items() if re.search(rf"(?<!\w)(?<!\d )(?:{words})(?!\w)", text)]
    for whole, part, scale in AMOUNT.findall(text):
        value = float(re.sub(r"\D", "", whole) + (f".{part}" if part else "")) * scale_of(scale)
        found.append(int(value) if value == int(value) else value)
    return found


class Failed(Exception):
    """A run that did not end with a text. It counts as nothing: a crash is quick."""


class Whisper:
    def __init__(self, cli, models, model):
        self.name = f"whisper {model}"
        self.path = os.path.join(models, f"ggml-{model}.bin")
        self.cli = cli
        self.download_mb = os.path.getsize(self.path) / 1e6

    def run(self, file, language):
        # As the app runs it (`recognizer.ts`), with its timestamps: without them (`-nt`) it leaves out most of a recording over 30 s.
        out, *cost = measured([self.cli, "-m", self.path, "-f", file, "-l", language, "-np", "-t", "4", *WHISPER_ARGS])
        lines = (re.sub(r"^\[[\d:.]+ --> [\d:.]+\]\s*", "", line).strip() for line in out.splitlines())
        text = " ".join(line for line in lines if line and not re.fullmatch(r"\[[^\]]*\]|\([^)]*\)|\*[^*]*\*", line))
        return {"text": text}, *cost


class Tinyasr:
    name = "tinyasr"

    def __init__(self, cli, models):
        self.cli = cli
        self.models = models
        with open(UPSTREAM, encoding="utf-8") as lines:
            upstream = json.load(lines)
        self.languages = list(upstream["languages"])
        self.download_mb = sum(model["download"]["bytes"] for model in upstream["models"].values()) / 1e6

    def run(self, file, language):
        candidates = "".join(f"candidate {code}\n" for code in self.languages) if language == "auto" else ""
        with open(file, "rb") as recording:
            stdin = f"neore-dictation 1\nlanguage {language}\n{candidates}\n".encode() + recording.read()
        out, *cost = measured([self.cli, self.models], stdin)
        return json.loads(out), *cost


def measured(cmd, stdin=b""):
    """(stdout, wall seconds, peak RSS MiB, CPU seconds) of a run that ended well and was measured whole."""
    out, wall, rss, cpu, code = peak_rss_and_cpu(cmd, stdin)
    if code != 0:
        raise Failed(f"exit code {code}: {out.strip()[:200]}")
    if not rss or cpu is None:
        raise Failed("its memory or CPU time could not be read")
    return out, wall, rss, cpu


def errors(clips):
    """Per language: the errors in all its clips over the length of all its texts, and their mean, so that words and characters are not mixed."""
    totals = {}
    for clip in clips:
        total = totals.setdefault(clip["language"], [0, 0])
        total[0] += clip["errors"]
        total[1] += clip["length"]
    rates = {language: 100 * wrong / length for language, (wrong, length) in totals.items()}
    return {"mean": sum(rates.values()) / len(rates), **rates}


def measure(engine, samples, index, fleurs_clips):
    clips = []

    def run(clip, language):
        try:
            return engine.run(os.path.join(samples, clip["file"]), language)
        except (Failed, ValueError) as error:
            sys.exit(f"{engine.name} failed on {clip['file']}: {error}")

    def timed(clip, language):
        """The run in the middle of three, by its time."""
        return sorted((run(clip, language) for _ in range(TIMING_RUNS)), key=lambda result: result[1])[TIMING_RUNS // 2]

    for clip in index:
        # The recordings for the check of the helper: `guard.py` compares it with the engine alone on them.
        if clip["set"] == "gaps":
            continue
        # What needs minutes for whisper runs whole where it gets all clips, and not at all or in part elsewhere.
        if clip["set"] == "timing" or (clip["set"] == "amounts" and fleurs_clips < 30) or (clip["set"] == "fleurs" and int(clip["file"].split("-")[2][:2]) >= fleurs_clips):
            continue
        result, wall, *_ = run(clip, clip["language"])
        reference, heard = normalise(clip["text"], clip["language"]), normalise(result["text"], clip["language"])
        extra = {key: result[key] for key in ("repaired", "missing") if key in result}
        if "amounts" in clip:
            found = amounts_in(result["text"])
            extra["amounts_right"] = sum(amount in found for amount in clip["amounts"])
        clips.append(
            {**clip, "heard": result["text"].strip(), "errors": edit_distance(reference, heard), "length": len(reference), "seconds": round(wall, 2), **extra}
        )

    report = {"engine": engine.name, "program_mb": os.path.getsize(engine.cli) / 1e6, "download_mb": engine.download_mb, "timing": {}}
    timing = {clip["file"].split("-")[1].removesuffix(".wav"): clip for clip in index if clip["set"] == "timing"}
    for name, clip in timing.items():
        if name == "10min" and report["timing"]["1min"]["seconds"] * 10 > LONG_LIMIT_S:
            report["timing"][name] = None
            continue
        result, wall, rss, cpu = timed(clip, "en") if name in ("10s", "11s") else run(clip, "en")
        heard = normalise(result["text"], "en")
        if not heard:
            sys.exit(f"{engine.name} gave no text for the {name} recording")
        report["timing"][name] = {"seconds": wall, "cpu_seconds": cpu, "peak_mb": rss}
        if clip["text"]:
            reference = normalise(clip["text"], "en")
            report["timing"][name]["error"] = 100 * edit_distance(reference, heard) / len(reference)

    if isinstance(engine, Tinyasr):
        few = [clip for clip in index if clip["set"] == "ours" or (clip["set"] == "fleurs" and clip["file"].endswith("0.wav"))]
        report["language_wrong"] = [clip["file"] for clip in few if run(clip, "auto")[0]["language"] != clip["language"]]
        report["language_clips"] = len(few)
        report["auto_10s"] = timed(timing["10s"], "auto")[1]
        report["older_x64_10s"] = {}
        if platform.machine().lower() in ("x86_64", "amd64"):
            variable, levels = OLDER_X64
            for level in levels:
                os.environ[variable] = level
                report["older_x64_10s"][level] = timed(timing["10s"], "en")[1]
            del os.environ[variable]
    return {**report, "clips": clips}


def main():
    # The texts are of every language, and Windows would print them in its own code page.
    sys.stdout.reconfigure(encoding="utf-8")
    arguments = argparse.ArgumentParser()
    for name in ("--samples", "--out", "--platform"):
        arguments.add_argument(name, required=True)
    for name in ("--whisper", "--whisper-models", "--tinyasr", "--tinyasr-models"):
        arguments.add_argument(name)
    arguments.add_argument("--model", action="append", default=[])
    arguments.add_argument("--whisper-clips", type=int, default=30)
    given = arguments.parse_args()

    with open(os.path.join(given.samples, "index.json"), encoding="utf-8") as lines:
        index = json.load(lines)
    results = []
    if given.tinyasr:
        results.append(measure(Tinyasr(given.tinyasr, given.tinyasr_models), given.samples, index, 30))
    for model in given.model:
        results.append(measure(Whisper(given.whisper, given.whisper_models, model), given.samples, index, given.whisper_clips))
    with open(given.out, "w", encoding="utf-8") as out:
        json.dump({"platform": given.platform, "results": results}, out, ensure_ascii=False, indent=1)
    for result in results:
        print(result["engine"], json.dumps(result["timing"]))


if __name__ == "__main__":
    main()
