"""Benchmark of the on-device speech recognisers: size, time, peak memory and accuracy (word error rate, or character error rate for ja/zh)
of whisper.cpp models and of the tinyasr helper (packages/dictation-tinyasr), scored by the same code on the same recordings.

Usage: python3 -I bench.py --samples <folder of samples.py> --out <result.json> --platform <name>
           [--tinyasr <neore-tinyasr> --tinyasr-models <folder>]
           [--whisper <whisper-cli> --whisper-models <folder> [--model small]... [--whisper-minutes <for all models together>]]

The result is written after each recogniser: one that is ended from outside loses its own numbers only.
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

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scoring import amounts_in, edit_distance, normalise  # noqa: E402

# A recogniser that hangs must not hold the whole job until its timeout and lose every result.
CLIP_TIMEOUT_S = 900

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
PACKAGES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages")
TIMING_RUNS = 3
# The ten-minute recording is skipped when the one-minute one says it would take longer than this.
LONG_LIMIT_S = 600

# The sets of samples.py that are scored, the ones that say most first. `gaps` is not here: `guard.py` compares the helper with the engine alone
# on it. `timing` always runs.
SCORED = ("fleurs", "amounts", "ours", "short", "fast", "numbers")


class Failed(Exception):
    """A run that did not end with a text. It counts as nothing: a crash is quick."""


class Engine:
    # The time for the scored clips; None takes them all.
    minutes = None

    def extras(self, _bench):
        """What only this recogniser is measured for, by name."""
        return {}


class Whisper(Engine):
    def __init__(self, cli, models, model, minutes):
        self.name = f"whisper {model}"
        self.path = os.path.join(models, f"ggml-{model}.bin")
        self.cli = cli
        self.download_mb = os.path.getsize(self.path) / 1e6
        self.minutes = minutes

    def run(self, file, language):
        # As the app runs it (`recognizer.ts`), with its timestamps: without them (`-nt`) it leaves out most of a recording over 30 s.
        out, *cost = measured([self.cli, "-m", self.path, "-f", file, "-l", language, "-np", "-t", "4", *WHISPER_ARGS])
        lines = (re.sub(r"^\[[\d:.]+ --> [\d:.]+\]\s*", "", line).strip() for line in out.splitlines())
        text = " ".join(line for line in lines if line and not re.fullmatch(r"\[[^\]]*\]|\([^)]*\)|\*[^*]*\*", line))
        return {"text": text}, *cost


class Tinyasr(Engine):
    name = "tinyasr"

    def __init__(self, cli, models):
        self.cli = cli
        self.models = models
        with open(os.path.join(PACKAGES, "dictation-tinyasr", "upstream.json"), encoding="utf-8") as lines:
            upstream = json.load(lines)
        self.languages = list(upstream["languages"])
        self.download_mb = sum(model["download"]["bytes"] for model in upstream["models"].values()) / 1e6

    def run(self, file, language):
        candidates = "".join(f"candidate {code}\n" for code in self.languages) if language == "auto" else ""
        with open(file, "rb") as recording:
            stdin = f"neore-dictation 1\nlanguage {language}\n{candidates}\n".encode() + recording.read()
        out, *cost = measured([self.cli, self.models], stdin)
        return json.loads(out), *cost

    def extras(self, bench):
        few = [clip for clip in bench.index if clip["set"] == "ours" or (clip["set"] == "fleurs" and clip["number"] % 10 == 0)]
        ten = bench.timing["10s"]
        older = {}
        if platform.machine().lower() in ("x86_64", "amd64"):
            variable, levels = OLDER_X64
            for level in levels:
                os.environ[variable] = level
                older[level] = bench.timed(ten, "en")[1]
            del os.environ[variable]
        return {
            "language_wrong": [clip["file"] for clip in few if bench.run(clip, "auto")[0]["language"] != clip["language"]],
            "language_clips": len(few),
            "auto_10s": bench.timed(ten, "auto")[1],
            "older_x64_10s": older,
        }


def measured(cmd, stdin=b""):
    """(stdout, wall seconds, peak RSS MiB, CPU seconds) of a run that ended well and was measured whole."""
    out, wall, rss, cpu, code = peak_rss_and_cpu(cmd, stdin)
    if code != 0:
        raise Failed(f"exit code {code}: {out.strip()[:200]}")
    if not rss or cpu is None:
        raise Failed("its memory or CPU time could not be read")
    return out, wall, rss, cpu


def scored(index, seconds, minutes):
    """The clips to score. In a limited time, by the seconds one clip takes: real speech first, a clip of every language at a time, then as many
    of the other sets as fit whole, since a part of a set says nothing."""
    sets = {name: [clip for clip in index if clip["set"] == name] for name in SCORED}
    if minutes is None:
        return [clip for clips in sets.values() for clip in clips]
    room = int(minutes * 60 / seconds)
    speech = sorted(sets.pop("fleurs"), key=lambda clip: clip["number"])
    languages = len({clip["language"] for clip in speech})
    taken = speech[: max(1, room // languages) * languages]
    if len(taken) < len(speech):
        return taken
    for clips in sets.values():
        if len(taken) + len(clips) <= room:
            taken += clips
    return taken


class Bench:
    """One recogniser on the recordings of samples.py."""

    def __init__(self, engine, samples, index):
        self.engine = engine
        self.samples = samples
        self.index = index
        self.timing = {clip["length"]: clip for clip in index if clip["set"] == "timing"}

    def run(self, clip, language):
        try:
            return self.engine.run(os.path.join(self.samples, clip["file"]), language)
        except (Failed, ValueError) as error:
            sys.exit(f"{self.engine.name} failed on {clip['file']}: {error}")

    def timed(self, clip, language):
        """The run in the middle of three, by its time."""
        return sorted((self.run(clip, language) for _ in range(TIMING_RUNS)), key=lambda result: result[1])[TIMING_RUNS // 2]

    def times(self):
        times = {}
        for name, clip in self.timing.items():
            if name == "10min" and times["1min"]["seconds"] * 10 > LONG_LIMIT_S:
                times[name] = None
                continue
            result, wall, rss, cpu = self.timed(clip, "en") if name in ("10s", "11s") else self.run(clip, "en")
            heard = normalise(result["text"], "en")
            if not heard:
                sys.exit(f"{self.engine.name} gave no text for the {name} recording")
            reference = normalise(clip["text"], "en")
            times[name] = {"seconds": wall, "cpu_seconds": cpu, "peak_mb": rss, "error": 100 * edit_distance(reference, heard) / len(reference)}
        return times

    def score(self, clip):
        result, wall, *_ = self.run(clip, clip["language"])
        reference, heard = normalise(clip["text"], clip["language"]), normalise(result["text"], clip["language"])
        extra = {key: result[key] for key in ("repaired", "missing") if key in result}
        if "amounts" in clip:
            found = amounts_in(result["text"])
            extra["amounts_right"] = sum(amount in found for amount in clip["amounts"])
        return {**clip, "heard": result["text"].strip(), "errors": edit_distance(reference, heard), "length": len(reference), "seconds": round(wall, 2), **extra}

    def measure(self):
        times = self.times()
        return {
            "engine": self.engine.name,
            "program_mb": os.path.getsize(self.engine.cli) / 1e6,
            "download_mb": self.engine.download_mb,
            "timing": times,
            **self.engine.extras(self),
            "clips": [self.score(clip) for clip in scored(self.index, times["10s"]["seconds"], self.engine.minutes)],
        }


def main():
    # The texts are of every language, and Windows would print them in its own code page.
    sys.stdout.reconfigure(encoding="utf-8")
    arguments = argparse.ArgumentParser()
    for name in ("--samples", "--out", "--platform"):
        arguments.add_argument(name, required=True)
    for name in ("--whisper", "--whisper-models", "--tinyasr", "--tinyasr-models"):
        arguments.add_argument(name)
    arguments.add_argument("--model", action="append", default=[])
    arguments.add_argument("--whisper-minutes", type=float, default=60)
    given = arguments.parse_args()

    with open(os.path.join(given.samples, "index.json"), encoding="utf-8") as lines:
        index = json.load(lines)
    engines = [Tinyasr(given.tinyasr, given.tinyasr_models)] if given.tinyasr else []
    engines += [Whisper(given.whisper, given.whisper_models, model, given.whisper_minutes / len(given.model)) for model in given.model]
    results = []
    for engine in engines:
        results.append(Bench(engine, given.samples, index).measure())
        with open(given.out, "w", encoding="utf-8") as out:
            json.dump({"platform": given.platform, "results": results}, out, ensure_ascii=False, indent=1)
        print(engine.name, len(results[-1]["clips"]), "clips", json.dumps(results[-1]["timing"]), flush=True)


if __name__ == "__main__":
    main()
