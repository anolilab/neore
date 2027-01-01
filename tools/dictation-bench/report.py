"""Turns the results of bench.py from all platforms into one page of tables, names the limits that do not hold and what was not checked.

Usage: python3 -I report.py --expect <platform,...> <result.json>...        (Markdown on stdout; exit code 1 when a limit is broken)
"""

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from scoring import mean, rates  # noqa: E402

HELPER = "tinyasr"
# The recogniser the app has where there is no GPU: what the helper has to be better than.
SHIPPED = "whisper small"
# A recogniser that is a platform's default finishes an 11 s clip in this many times its length on a four-core runner (`real-helper.test.ts`).
BUDGET = 1.5
CLIP_SECONDS = 11
# Points a language may be worse than with the shipped recogniser, on 30 clips. Less than this is chance.
WORSE = 3
# The ten-minute recording is the English clips one after the other. More errors than on the clips alone, in points, is text left out.
LONG_WORSE = 5


def table(head, rows):
    return ["| " + " | ".join(head) + " |", "|" + " --- |" * len(head), *("| " + " | ".join(str(cell) for cell in row) + " |" for row in rows), ""]


def of(result, name):
    return [clip for clip in result["clips"] if clip["set"] == name]


class Page:
    def __init__(self, platforms):
        self.platforms = platforms
        self.lines = ["## On-device speech recognisers", ""]
        self.broken = []
        self.unchecked = []

    def limit(self, holds, what):
        if not holds:
            self.broken.append(what)

    def results(self):
        for platform in self.platforms:
            for result in platform["results"]:
                yield platform["platform"], result

    def real_speech(self):
        languages = list(dict.fromkeys(clip["language"] for _, result in self.results() for clip in of(result, "fleurs")))
        rows = []
        for platform in self.platforms:
            by_name = {result["engine"]: result for result in platform["results"]}
            clips = {name: {clip["file"]: clip for clip in of(result, "fleurs")} for name, result in by_name.items()}
            shared = set.intersection(*map(set, clips.values()))
            errors = {name: rates(clip for file, clip in own.items() if file in shared) for name, own in clips.items()}
            for name, by_language in errors.items():
                rows.append([platform["platform"], name, len(shared), f"**{mean(by_language.values()):.1f}**", *(f"{by_language[language]:.1f}" for language in languages)])
            if HELPER not in errors or SHIPPED not in errors:
                self.unchecked.append(f"{platform['platform']}: errors against {SHIPPED}, one of the two was not measured")
                continue
            mine, theirs = errors[HELPER], errors[SHIPPED]
            self.limit(mean(mine.values()) < mean(theirs.values()), f"{platform['platform']}: the mean error is not below that of {SHIPPED}")
            if len(shared) < len(clips[HELPER]):
                self.unchecked.append(f"{platform['platform']}: errors of each language against {SHIPPED}, which had {len(shared)} clips there")
                continue
            for language in languages:
                self.limit(mine[language] - theirs[language] <= WORSE, f"{platform['platform']}: {language} is {mine[language] - theirs[language]:.1f} points worse than with {SHIPPED}")
        self.lines += ["Error on real speech (FLEURS, the clips all recognisers of the platform had), in %: words, and characters for ja and zh", ""]
        self.lines += table(["Platform", "Recogniser", "Clips", "Mean", *languages], rows)

    def amounts(self):
        rows, languages = [], None
        for platform, result in self.results():
            counts = {}
            for clip in of(result, "amounts"):
                count = counts.setdefault(clip["language"], [0, 0])
                count[0] += clip["amounts_right"]
                count[1] += len(clip["amounts"])
            if not counts:
                self.unchecked.append(f"{platform}: amounts with {result['engine']}, which did not run there")
                continue
            languages = languages or list(counts)
            rows.append([platform, result["engine"], *(f"{counts[language][0]} of {counts[language][1]}" for language in languages)])
        self.lines += ["Round thousands in real speech that came out right (FLEURS)", ""]
        self.lines += table(["Platform", "Recogniser", *(languages or [])], rows)

    def speed(self):
        rows = []
        for platform, result in self.results():
            timing, name = result["timing"], f"{platform}: {result['engine']}"
            cells = [f"{time['seconds']:.2f} ({time['cpu_seconds']:.1f})" if time else "not run" for time in timing.values()]
            errors = [f"{timing[length]['error']:.1f}" if timing[length] else "not run" for length in ("1min", "10min")]
            memory = [f"{timing[length]['peak_mb']:.0f}" if timing[length] else "not run" for length in ("10s", "10min")]
            # Speech that is neither in the text nor said to be missing.
            empty = sum(not clip["heard"] and not clip.get("missing") for clip in result["clips"])
            rows.append([platform, result["engine"], *cells, *errors, empty, *memory, f"{result['program_mb']:.1f}", f"{result['download_mb']:.0f}"])
            if result["engine"] != HELPER:
                continue
            factor = timing["11s"]["seconds"] / CLIP_SECONDS
            self.limit(factor <= BUDGET, f"{name} takes {factor:.2f} times the clip, over the budget of {BUDGET}")
            self.limit(empty == 0, f"{name} has no text for {empty} clips and does not say so")
            if timing["10min"]:
                alone = rates(of(result, "fleurs"))["en"]
                self.limit(timing["10min"]["error"] <= alone + LONG_WORSE, f"{name} has {timing['10min']['error']:.1f} % errors in ten minutes, and {alone:.1f} % in the same clips alone")
            else:
                self.unchecked.append(f"{name}, ten minutes")
        self.lines += ["Time with the start of the process, in seconds (CPU seconds in brackets); errors of the long recordings in %; clips without any text or word about it", ""]
        self.lines += table(["Platform", "Recogniser", "10 s", "11 s", "1 min", "10 min", "Error, 1 min", "Error, 10 min", "No text", "Peak MB, 10 s", "Peak MB, 10 min", "Program MB", "Download MB"], rows)

    def helper_alone(self):
        rows = []
        for platform, result in self.results():
            if result["engine"] != HELPER:
                continue
            clips = result["clips"]
            false = [clip["file"] for clip in of(result, "numbers") if clip["missing"] and clip["errors"] * 4 < clip["length"]]
            self.limit(not false, f"{platform}: speech is called missing in clips with numbers that are whole: {', '.join(false)}")
            older = ", ".join(f"{level} {seconds:.2f}" for level, seconds in result["older_x64_10s"].items())
            rows.append(
                [
                    platform,
                    *(f"{mean(rates(of(result, name)).values()):.1f}" for name in ("fleurs", "ours", "short", "fast")),
                    sum(clip["repaired"] > 0 for clip in clips),
                    sum(bool(clip["missing"]) for clip in clips),
                    f"{len(result['language_wrong'])} of {result['language_clips']}",
                    f"{result['auto_10s']:.2f}",
                    older or "-",
                ]
            )
        self.lines += [f"{HELPER} alone: errors in %, and what its check for left-out speech did", ""]
        self.lines += table(["Platform", "Real speech", "Our prompts", "One or two words", "Said fast", "Clips repaired", "Clips with a gap", "Wrong language", "10 s, language detected", "10 s as on an older x64 processor"], rows)


def main():
    arguments = argparse.ArgumentParser()
    arguments.add_argument("--expect", required=True)
    arguments.add_argument("files", nargs="+")
    given = arguments.parse_args()

    platforms = []
    for path in given.files:
        with open(path, encoding="utf-8") as lines:
            platforms.append(json.load(lines))
    page = Page(sorted(platforms, key=lambda platform: platform["platform"]))
    there = {platform["platform"] for platform in platforms}
    # A platform without a result is a failed job, and not one more thing to read past.
    page.broken += [f"{name}: no result" for name in given.expect.split(",") if name not in there]
    page.real_speech()
    page.amounts()
    page.speed()
    page.helper_alone()

    page.lines += [f"- Limit broken: {what}" for what in page.broken] or [f"All limits hold that were checked{', but not all were' if page.unchecked else ''}."]
    page.lines += [f"- Not checked: {what}" for what in page.unchecked]
    print("\n".join(page.lines))
    sys.exit(1 if page.broken else 0)


if __name__ == "__main__":
    main()
