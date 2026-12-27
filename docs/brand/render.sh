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

# photo <file> <width,height> <query>: a picture, or one layer of it, as WebP on nothing.
photo() {
    browse --default-background-color=00000000 --force-device-scale-factor=2 --virtual-time-budget=4000 \
        --window-size="$2" --screenshot="$1.png" "file://$here/art.html?$3" >/dev/null
    magick "$1.png" -strip -quality 72 -define webp:alpha-quality=60 -define webp:method=6 "$1.webp"
}

# art.html?list prints every picture as "@ name width,height layer,layer@"; one without layers does not move.
browse --dump-dom "file://$here/art.html?list" | grep -oE '@ [a-z-]+ [0-9]+,[0-9]+ [a-z,]*' | cut -c3- >"$tmp/list"

while read -r name size layers; do
    wanted "$name" "$@" || continue

    if [ -n "$layers" ]; then
        browse --virtual-time-budget=4000 --window-size="$size" --dump-dom "file://$here/art.html?scene=$name&svg" |
            grep -oE '@[A-Za-z0-9+/=]{99,}@' | tr -d '@' | base64 -d >"$tmp/$name.svg"

        for layer in ${layers//,/ }; do
            photo "$tmp/$name-$layer" "$size" "scene=$name&layer=$layer"
            base64 -w0 "$tmp/$name-$layer.webp" >"$tmp/data"
            # The photo is too long for an argument, so sed reads it from the file.
            sed -i -e "s|%$layer%|\n%$layer%\n|" "$tmp/$name.svg"
            sed -i -e "/^%$layer%\$/{r $tmp/data
d}" "$tmp/$name.svg"
            tr -d '\n' <"$tmp/$name.svg" >"$tmp/joined" && mv "$tmp/joined" "$tmp/$name.svg"
        done

        { cat "$tmp/$name.svg" && echo; } >"$out/$name.svg"
        continue
    fi

    # The beam only joins up at its real size. An SVG around the picture gives it that size: GitHub keeps no width on a <source>.
    photo "$tmp/$name" "$size" "scene=$name"
    printf '<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d"><image width="100%%" height="100%%" href="data:image/webp;base64,%s"/></svg>\n' \
        "${size%,*}" "${size#*,}" "$(base64 -w0 "$tmp/$name.webp")" >"$out/$name.svg"
done <"$tmp/list"

# Stands in for a beam piece on a narrow page, where the text takes the full width.
echo '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' >"$out/none.svg"
