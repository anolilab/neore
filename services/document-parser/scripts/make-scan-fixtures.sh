#!/usr/bin/env bash
# Regenerates the German scans under test/fixtures/ (inputs only; the known text is
# test/fixtures/scan-german.txt). Needs ImageMagick 7 (`magick`) and the Liberation Serif font:
#
#     bash scripts/make-scan-fixtures.sh [output directory]
#
# Nothing private and nothing downloaded: the text below is written for this file. The scans are
# what the OCR tests (`cargo test --features ocr`) and the measurements in README.md read.
set -euo pipefail

out="${1:-$(dirname "$0")/../test/fixtures}"
font="${FONT:-/usr/share/fonts/liberation/LiberationSerif-Regular.ttf}"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# One paragraph: umlauts, sharp s, a section sign, thousands separators and a phone number.
cat > "$tmp/para.txt" <<'TEXT'
Gemäß § 12 Absatz 3 des Gesetzes über die Prüfung von Größen und Maßen müssen Händler die Verpackungen für Käse, Öle und Süßwaren so kennzeichnen, dass Verbraucher den Preis je Kilogramm auf einen Blick erkennen können. Die Überwachungsbehörde in Düsseldorf prüft jährlich über 2.400 Betriebe; bei Verstößen drohen Bußgelder bis zu 50.000 Euro. Änderungen der Verordnung treten am 1. März 2027 in Kraft. Ausnahmen gelten für Fußgängerzonen, Märkte und Gaststätten mit weniger als zehn Beschäftigten. Weitere Auskünfte erteilt das Ordnungsamt Köln unter der Rufnummer 0221 / 555 0142.
TEXT
tr '\n' ' ' < "$tmp/para.txt" | sed 's/ *$//' > "$out/scan-german.txt"
printf '\n' >> "$out/scan-german.txt"

# A4 at 200 DPI, 30 px text (about 11 pt).
magick -density 200 -background white -fill black -font "$font" -pointsize 30 -size 1414x \
  caption:@"$tmp/para.txt" -bordercolor white -border 120 -gravity north -background white \
  -extent 1654x2339 -colorspace Gray "$tmp/clean.png"
magick "$tmp/clean.png" -strip -define png:compression-level=9 "$out/scan-german.png"

# A worse copy: skewed 1.2 degrees, blurred, noisy, 150 DPI, JPEG.
magick "$tmp/clean.png" -rotate 1.2 -blur 0x1.1 -attenuate 0.6 -seed 42 +noise Gaussian \
  -brightness-contrast -5x-20 -background white -gravity center -extent 1654x2339 \
  -resize 75% -strip -quality 60 "$out/scan-german-degraded.jpg"

# Three pages: the scan, a blank one, and the scan turned a quarter.
magick -size 1654x2339 xc:white -colorspace Gray "$tmp/blank.png"
magick "$tmp/clean.png" -rotate 90 "$tmp/turned.png"
magick -density 200 "$tmp/clean.png" "$tmp/blank.png" "$tmp/turned.png" -compress jpeg -quality 60 \
  -strip "$out/scan-german.pdf"

# Other formats the OCR build reads: WebP, and a two-frame TIFF (the scan, then the worse copy).
magick "$tmp/clean.png" -strip -quality 75 "$out/scan-german.webp"
magick "$tmp/clean.png" "$out/scan-german-degraded.jpg" -monochrome -compress group4 "$out/scan-german-2frames.tiff"
