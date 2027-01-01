"""How a recogniser's text is compared with what was said: the same for every recogniser and every script here."""

import re
import unicodedata

# Written without spaces: characters are counted there and not words.
CHAR_LANGS = {"ja", "zh"}

# What multiplies the digits before it: "30 mil", "10 tysięcy".
SCALES = dict.fromkeys(("mil", "mila", "mille", "thousand", "tausend"), 1000)
AMOUNT = re.compile(r"(\d+(?:[.,' ]\d{3}(?!\d))*)(?:[.,](\d+))?(?: ?((?:mila|mille|mil|thousand|tausend|tys\w*|(?:milli?o|milló|milh)\w*)(?!\w)))?")
# Chinese and Japanese: "33万", "3万3千", "一万", "三万五千二百".
EAST_ASIAN = {letter: value for value, letters in enumerate(("〇零", "一", "二两兩", "三", "四", "五", "六", "七", "八", "九")) for letter in letters}
EAST_ASIAN_SCALES = {"十": 10, "百": 100, "千": 1000, "万": 10_000, "萬": 10_000, "億": 10**8, "亿": 10**8}
_LETTERS = "".join([*EAST_ASIAN, *EAST_ASIAN_SCALES])
EAST_ASIAN_AMOUNT = re.compile(rf"(?=[\d.,]*[{_LETTERS}])(?:\d+(?:,\d{{3}})*(?:\.\d+)?|[{_LETTERS}])+")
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


def rates(clips):
    """Per language: the errors in all its clips over the length of all its texts, in %. Words and characters are never mixed."""
    totals = {}
    for clip in clips:
        total = totals.setdefault(clip["language"], [0, 0])
        total[0] += clip["errors"]
        total[1] += clip["length"]
    return {language: 100 * wrong / length for language, (wrong, length) in totals.items()}


def mean(values):
    values = list(values)
    return sum(values) / len(values)


def scale_of(word):
    if word.startswith("mil") and word not in SCALES:
        return 1_000_000
    return 1000 if word.startswith("tys") else SCALES.get(word, 1)


def east_asian(written):
    """The number: groups of up to four places, each with 万 or 億 behind it."""
    total = group = digits = 0
    for part in re.findall(r"[\d.,]+|.", written):
        scale = EAST_ASIAN_SCALES.get(part)
        if scale is None:
            digits = EAST_ASIAN[part] if part in EAST_ASIAN else float(part.replace(",", ""))
        elif scale < 10_000:
            group += (digits or 1) * scale
            digits = 0
        else:
            # 千 alone is a thousand, 万 alone is no number.
            total += (group + digits) * scale
            group = digits = 0
    return total + group + digits


def amounts_in(text):
    """The whole amounts written in a text, as numbers."""
    text = re.sub(r"\s", " ", unicodedata.normalize("NFKC", text).lower())
    found = [amount for amount, words in IN_WORDS.items() if re.search(rf"(?<!\w)(?<!\d )(?:{words})(?!\w)", text)]
    found += map(east_asian, EAST_ASIAN_AMOUNT.findall(text))
    # What is left: the 33 of "33万" is no amount of its own.
    for whole, part, scale in AMOUNT.findall(EAST_ASIAN_AMOUNT.sub(" ", text)):
        value = float(re.sub(r"\D", "", whole) + (f".{part}" if part else "")) * scale_of(scale)
        found.append(int(value) if value == int(value) else value)
    return found
