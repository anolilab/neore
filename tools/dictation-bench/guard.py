"""Measures what the check for left-out speech does (packages/dictation-tinyasr, `recognize.rs`): the engine alone against the checked
text, on the recordings of samples.py as they are and changed so that the engine leaves more out. Prints the tables of that package's
README.

Usage: python3 -I guard.py <guard> <models folder> <folder of samples.py> [--amounts <folder of amounts.py>]
       <guard> is built by `cargo build --release --example guard`. Needs ffmpeg.
"""

import argparse
import array
import json
import os
import subprocess
import sys
import tempfile
import unicodedata
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from samples import decode, read, with_gaps, write  # noqa: E402
from scoring import CHAR_LANGS, amounts_in, edit_distance, normalise  # noqa: E402

PROCESSES = 5
# So many words in a row, or characters of Japanese and Chinese, that are not in the text count as a lost stretch; all of them, where fewer were
# said.
LOST_WORDS, LOST_CHARACTERS = 4, 8
# So many characters in a row that stand for nothing count as a word nobody said, where words cannot be counted.
INVENTED_CHARACTERS = 4


def longest_loss(reference, heard):
    """The longest run of the reference that the text has nothing for."""
    rows, columns = len(reference), len(heard)
    cost = [[0] * (columns + 1) for _ in range(rows + 1)]
    for i in range(rows + 1):
        for j in range(columns + 1):
            if i == 0 or j == 0:
                cost[i][j] = i + j
            else:
                cost[i][j] = min(cost[i - 1][j] + 1, cost[i][j - 1] + 1, cost[i - 1][j - 1] + (reference[i - 1] != heard[j - 1]))
    i, j, run, longest = rows, columns, 0, 0
    while i > 0:
        if j > 0 and cost[i][j] == cost[i - 1][j - 1] + (reference[i - 1] != heard[j - 1]):
            i, j, run = i - 1, j - 1, 0
        elif cost[i][j] == cost[i - 1][j] + 1:
            i, run = i - 1, run + 1
            longest = max(longest, run)
        else:
            j -= 1
    return longest


def invented_run(reference, heard):
    """The longest run of words in a text that stand for nothing in the reference: what nobody said. A misheard word stands for the one said."""
    # (errors, the run of insertions this ends in, the longest so far) of the best way to read the first words of one as the first of the other.
    before = [(j, j, j) for j in range(len(heard) + 1)]
    for i, said in enumerate(reference, 1):
        row = [(i, 0, 0)]
        for j, word in enumerate(heard, 1):
            left = row[j - 1]
            row.append(
                min(
                    (before[j - 1][0] + (said != word), 0, before[j - 1][2]),
                    (before[j][0] + 1, 0, before[j][2]),
                    (left[0] + 1, left[1] + 1, max(left[2], left[1] + 1)),
                    key=lambda way: (way[0], way[2]),
                )
            )
        before = row
    return before[-1][2]


def not_kept(words, checked):
    """The engine's own words that are not in the checked text as they were, in their order: text and times."""
    rest = iter(checked)
    return [word for word in words if word not in rest]


def characters(text, _language):
    """Letters and digits alone: a number is the same number with and without its spaces and marks."""
    return [letter for letter in unicodedata.normalize("NFKC", text).lower() if letter.isalnum()]


def recognise(program, models, jobs):
    """jobs: (language, file). The answers in the same order."""
    parts = [jobs[start::PROCESSES] for start in range(PROCESSES)]

    def run(part):
        stdin = "".join(f"{language}\t{file}\n" for language, file in part).encode()
        done = subprocess.run([program, models], input=stdin, stdout=subprocess.PIPE, check=True)
        return [json.loads(line) for line in done.stdout.decode().splitlines()]

    with ThreadPoolExecutor(PROCESSES) as pool:
        answers = list(pool.map(run, parts))
    return [answers[at % PROCESSES][at // PROCESSES] for at in range(len(jobs))]


def changed(clips, folder, name, effect):
    out = [{**clip, "path": os.path.join(folder, f"{name}-{clip['file']}")} for clip in clips]
    with ThreadPoolExecutor(8) as pool:
        list(pool.map(lambda pair: decode(pair[0]["path"], pair[1]["path"], effect), zip(clips, out)))
    return out


def with_paths(clips, folder):
    return [{**clip, "path": os.path.join(folder, clip["file"])} for clip in clips]


def joined(clips, folder, size=6):
    """Recordings of six clips of one language, 0.2 s apart: other voices at other levels follow each other."""
    out = []
    for language in dict.fromkeys(clip["language"] for clip in clips):
        group = [clip for clip in clips if clip["language"] == language]
        for start in range(0, len(group), size):
            part = group[start : start + size]
            path = os.path.join(folder, f"joined-{language}-{start:02d}.wav")
            samples = array.array("h")
            for clip in part:
                samples += read(clip["path"]) + array.array("h", bytes(6400))
            write(path, samples)
            out.append({"file": os.path.basename(path), "path": path, "language": language, "text": " ".join(clip["text"] for clip in part)})
    return out


def compare(clips, answers, split):
    """What the check changes: the mean error over the languages and the clips with a lost stretch, by the engine alone and with it; and the
    clips where it did what it must never do: change, lose or move a word of the engine's, or add one that nobody said."""
    ways = ("wide", "checked")
    totals = {way: {} for way in ways}
    lost = dict.fromkeys(ways, 0)
    touched, invented, silent, whole = [], [], [], []
    for clip, answer in zip(clips, answers):
        language = clip["language"]
        reference = split(clip["text"], language)
        heard = {way: split(answer[way]["text"], language) for way in ways}
        gone = {}
        for way in ways:
            total = totals[way].setdefault(language, [0, 0])
            total[0] += edit_distance(reference, heard[way])
            total[1] += len(reference)
            most = LOST_WORDS if split is normalise and language not in CHAR_LANGS else LOST_CHARACTERS
            gone[way] = longest_loss(reference, heard[way]) >= min(most, len(reference))
            lost[way] += gone[way]
        times = [word[1] for word in answer["checked"]["words"]]
        if not_kept(answer["wide"]["words"], answer["checked"]["words"]) or times != sorted(times):
            touched.append(clip["file"])
        run = invented_run(reference, heard["checked"])
        # A misheard word of Japanese or Chinese can have a few characters more than the right one.
        if run > invented_run(reference, heard["wide"]) and run >= (1 if split is normalise and language not in CHAR_LANGS else INVENTED_CHARACTERS):
            invented.append(clip["file"])
        if gone["checked"] and not answer["checked"]["missing"]:
            silent.append(clip["file"])
        if answer["checked"]["missing"] and not gone["checked"]:
            whole.append(clip["file"])
    mean = {way: sum(100 * wrong / length for wrong, length in totals[way].values()) / len(totals[way]) for way in ways}
    return mean, lost, touched, invented, silent, whole


def count_amounts(given, title, clips):
    """How many round thousands the engine gets wrong, and whether its two searches tell."""
    answers = recognise(given.program, given.models, [(clip["language"], clip["path"]) for clip in clips])
    print(f"\n| {title} | Said | Wrong | Wrong in its narrow search | Wrong in both | Wrong, and the two differ | Right, and the two differ |\n|" + " --- |" * 7)
    for language in dict.fromkeys(clip["language"] for clip in clips):
        counts = [0] * 6
        for clip, answer in zip(clips, answers):
            if clip["language"] != language:
                continue
            wide, narrow = (amounts_in(answer[way]["text"]) for way in ("wide", "narrow"))
            for amount in clip["amounts"]:
                right, right_narrow, differ = amount in wide, amount in narrow, sorted(wide) != sorted(narrow)
                for at, fact in enumerate((True, not right, not right_narrow, not right and not right_narrow, not right and differ, right and differ)):
                    counts[at] += fact
                if given.details and not right:
                    print("  ", clip["file"], amount, "|", answer["wide"]["text"], "|", answer["narrow"]["text"])
        print(f"| {language} | {' | '.join(map(str, counts))} |")


def check(given, sets):
    """Prints a row for each set, and returns the clips where the check did what it must not do."""
    failed = []
    for name, clips, split in sets:
        answers = recognise(given.program, given.models, [(clip["language"], clip["path"]) for clip in clips])
        mean, lost, touched, invented, silent, whole = compare(clips, answers, split)
        repaired = sum(answer["checked"]["repaired"] > 0 for answer in answers)
        missing = [clip["file"] for clip, answer in zip(clips, answers) if answer["checked"]["missing"]]
        print(f"| {name} | {mean['wide']:.2f} | {mean['checked']:.2f} | {lost['wide']} | {lost['checked']} | {len(silent)} | {repaired} | {len(missing)} | {len(whole)} | {len(touched)} | {len(invented)} |", flush=True)
        failed += touched + invented
        # A sentence can lose a few words in a way that no check sees. A whole recording cannot.
        failed += [clip["file"] for clip, answer in zip(clips, answers) if not answer["checked"]["text"] and not answer["checked"]["missing"]]
        if given.details:
            print("   changed", touched, "\n   invented", invented, "\n   lost and not said", silent, "\n   missing", missing, "\n   nothing lost", whole)
    return failed


def count_languages(given, clips, folder):
    """How often the language is told wrong from the start of a clip, and what the limit of the probability catches."""
    print("\n| Start of the clip | Language wrong | of these below the limit | right, below the limit |\n| --- | --- | --- | --- |")
    for seconds in (1, 2, 3, None):
        jobs = [("auto", clip["path"]) for clip in clips]
        if seconds:
            # From where the speech begins: 0.3 s of room before it says nothing about a language.
            heads = changed(clips, folder, f"head{seconds}", f"silenceremove=start_periods=1:start_threshold=-35dB,atrim=end={seconds}")
            jobs = [("auto", clip["path"]) for clip in heads]
        found = [(clip["language"], answer["checked"]["language"], answer["checked"]["sure"]) for clip, answer in zip(clips, recognise(given.program, given.models, jobs))]
        wrong = [sure for language, heard, sure in found if heard is not None and heard != language]
        right = [sure for language, heard, sure in found if heard == language]
        print(f"| {f'first {seconds} s' if seconds else 'all'} | {len(wrong)} of {len(clips)} | {wrong.count(False)} | {right.count(False)} |")


def main():
    arguments = argparse.ArgumentParser()
    for name in ("program", "models", "samples"):
        arguments.add_argument(name)
    arguments.add_argument("--amounts")
    arguments.add_argument("--plain", action="store_true", help="only the recordings as samples.py made them; needs no ffmpeg")
    arguments.add_argument("--gaps", type=int, default=150, help="recordings with a quiet or fast sentence, per language")
    arguments.add_argument("--details", action="store_true", help="name the clips that changed")
    given = arguments.parse_args()

    with open(os.path.join(given.samples, "index.json"), encoding="utf-8") as lines:
        index = [{**clip, "path": os.path.join(given.samples, clip["file"])} for clip in json.load(lines)]

    def of(name):
        return [clip for clip in index if clip["set"] == name]

    real = of("fleurs")
    others = [
        (f"{len(of('short'))} recordings of one or two words", of("short"), normalise),
        (f"{len(of('numbers'))} clips with numbers and spelled letters (errors in characters)", of("numbers"), characters),
    ]
    print("| Recordings | Error, engine alone | With the check | Lost, engine alone | With the check | Of these not said to be `missing` | Repaired | `missing` | Of these nothing lost | Changed or moved | Invented |")
    print("|" + " --- |" * 11)
    if given.plain:
        sets = [(f"{len(real)} clips of real speech", real, normalise), (f"{len(of('gaps'))} recordings with a quiet or fast sentence", of("gaps"), normalise), *others]
        failed = check(given, sets)
    else:
        with tempfile.TemporaryDirectory() as folder:
            faster = changed(real, folder, "fast14", "atempo=1.4")
            sets = [
                (f"{len(real)} clips of real speech", real, normalise),
                ("the same, 1.4 times as fast", faster, normalise),
                ("the same, 1.8 times as fast", changed(real, folder, "fast18", "atempo=1.8"), normalise),
                ("the same, begun 1.5 s late, often inside a word", changed(real, folder, "late", "atrim=start=1.5"), normalise),
                ("the same, at a tenth of their level", changed(real, folder, "quiet", "volume=0.1"), normalise),
                (f"{9 * given.gaps} recordings of two to five sentences, one of them quiet or fast", with_paths(with_gaps(folder, given.gaps), folder), normalise),
                ("recordings of six clips each, 1.4 times as fast", joined(faster, folder), normalise),
                *others,
            ]
            failed = check(given, sets)
            count_languages(given, real[::2], folder)

    count_amounts(given, "Amounts in real speech", of("amounts"))
    if given.amounts:
        with open(os.path.join(given.amounts, "index.json"), encoding="utf-8") as lines:
            count_amounts(given, "Amounts read by a synthetic voice", with_paths(json.load(lines), given.amounts))
    if failed:
        sys.exit(f"the check did what it must not do, in {', '.join(failed)}")


if __name__ == "__main__":
    main()
