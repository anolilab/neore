"""Makes the recordings that show how often an amount loses a zero: 20 amounts in each language, read by a synthetic voice of macOS.
`guard.py --amounts` adds them to the clips of real speech. Not in the repository and not part of the benchmark, which runs on every platform.

Usage: python3 -I amounts.py <folder>        (macOS, needs ffmpeg)
"""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from samples import decode  # noqa: E402

AMOUNTS = [300, 800, 1000, 2000, 4000, 4050, 7300, 8000, 10000, 12500, 15000, 20000, 40000, 60200, 80000, 100000, 300000, 905000, 1000000, 2500000]
# Language: voice, what stands between groups of three digits, and the sentence.
VOICES = {
    "en": ("Samantha", ",", "The price is {} dollars."),
    "de": ("Anna", ".", "Der Preis ist {} Euro."),
    "es": ("Mónica", ".", "El precio es de {} euros."),
    "fr": ("Thomas", " ", "Le prix est de {} euros."),
    "it": ("Alice", ".", "Il prezzo è di {} euro."),
    "pl": ("Zosia", " ", "Cena wynosi {} złotych."),
    "pt": ("Luciana", ".", "O preço é de {} reais."),
    "ja": ("Kyoko", ",", "価格は{}円です。"),
    "zh": ("Tingting", "", "价格是{}元。"),
}


def main():
    folder = sys.argv[1]
    os.makedirs(folder, exist_ok=True)
    clips = [
        {"set": "amounts", "file": f"amounts-{language}-{amount}.wav", "language": language, "amounts": [amount], "text": sentence.format(f"{amount:,}".replace(",", mark)), "voice": voice}
        for language, (voice, mark, sentence) in VOICES.items()
        for amount in AMOUNTS
    ]

    def make(clip):
        path = os.path.join(folder, clip["file"])
        subprocess.run(["say", "-v", clip["voice"], "-o", f"{path}.aiff", clip["text"]], check=True, stdin=subprocess.DEVNULL)
        decode(f"{path}.aiff", path)
        os.remove(f"{path}.aiff")

    with ThreadPoolExecutor(6) as pool:
        list(pool.map(make, clips))
    with open(os.path.join(folder, "index.json"), "w", encoding="utf-8") as out:
        json.dump(clips, out, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
