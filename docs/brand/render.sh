#!/usr/bin/env bash
# Renders the README pictures from art.html into docs/images/readme/.
# Usage: docs/brand/render.sh [picture ...]      (default: every picture)
# Needs Chromium and ImageMagick. Set CHROMIUM to use another browser binary.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/../images/readme"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$out"

browse() {
    "${CHROMIUM:-chromium}" --headless --disable-gpu --hide-scrollbars --allow-file-access-from-files \
        --user-data-dir="$tmp/profile" "$@" 2>/dev/null </dev/null
}

wanted() {
    [ "$#" -eq 1 ] || [[ " ${*:2} " == *" $1 "* ]]
}

# art.html?list prints every picture as "@ name width,height".
browse --dump-dom "file://$here/art.html?list" | grep -oE '@ [a-z-]+ [0-9]+,[0-9]+' | cut -c3- >"$tmp/list"

while read -r name size; do
    wanted "$name" "$@" || continue

    browse --default-background-color=00000000 --force-device-scale-factor=2 --virtual-time-budget=4000 \
        --window-size="$size" --screenshot="$tmp/$name.png" "file://$here/art.html?scene=$name" >/dev/null
    magick "$tmp/$name.png" -strip -quality 72 -define webp:alpha-quality=60 -define webp:method=6 "$tmp/$name.webp"

    case "$name" in
        hero* | start | split | join | end | run-*)
            # The beam only joins up at its real size. An SVG around the picture gives it that size: GitHub keeps no width on a <source>.
            printf '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d"><image width="100%%" height="100%%" href="data:image/webp;base64,%s"/></svg>\n' \
                "${size%,*}" "${size#*,}" "$(base64 -w0 "$tmp/$name.webp")" >"$out/$name.svg"
            ;;
        *) mv "$tmp/$name.webp" "$out/$name.webp" ;;
    esac
done <"$tmp/list"

# The product screen is a photo of the real app; see README.md for how to take it again.
if wanted chats "$@"; then
    magick "$here/screens/chats.webp" -strip -resize 1676x -quality 82 "$out/chats.webp"
    magick "$here/screens/chats.webp" -strip -crop 672x944+0+90 +repage -quality 82 "$out/chats-narrow.webp"
fi

# Stands in for a beam piece on a narrow page, where the text takes the full width.
echo '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' >"$out/none.svg"
