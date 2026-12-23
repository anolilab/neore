/*
 * The Neore spectrum: slats of visible light, cut at the slope of the mark's diagonal, with printed grain.
 * The brand page and every README picture draw with this one file, so a colour changed here changes everywhere.
 *
 *   NeoreSpectrum.paint(canvas, slats)
 *
 * Slats also run side by side as one beam, see paintBeam().
 *
 * A slat is { x, w, top, len } in CSS pixels. `x` is its left edge at y = 0; every slat leans by LEAN.
 * Colour runs down the slat from violet (top) to red (bottom) and dissolves into the page at both ends.
 * The canvas stays transparent around the slats. Nothing is random: the same input gives the same pixels.
 */
(function (root) {
    "use strict";

    /** Horizontal shift per pixel down: the diagonal of the N, about 57 degrees. */
    const LEAN = 0.65;

    /** Position along a slat (0 top, 1 bottom) and its colour. */
    const STOPS = [
        [0, "#3a14b8"],
        [0.17, "#3512a6"],
        [0.32, "#2f6df2"],
        [0.45, "#4fdcf0"],
        [0.54, "#6df09a"],
        [0.65, "#f2e04e"],
        [0.76, "#f79a2e"],
        [0.87, "#e8365c"],
        [1, "#5a1238"],
    ];

    /** The two shapes of the mark, in a 320 x 187 box. */
    const MARK = [
        "M301.14 75.8889C282.14 101.389 254.14 149.889 248.14 156.389C242.14 162.889 234.849 160.645 230.64 154.389C208.704 121.786 146.352 14.1179 139.64 4.88888C131.64 -6.1111 121.14 4.88888 121.14 4.88888C121.14 4.88888 111.5 55 112.5 58C113.5 61 116.14 66.8889 116.14 66.8889C116.14 66.8889 167.14 165.389 169.64 169.389C172.121 173.359 179.64 185.889 189.14 185.889H231.14C243.546 185.889 256.64 175.056 260.14 169.389C273.973 147.389 303.74 100.389 312.14 88.3889C320.54 76.3889 319.64 66.7222 318.14 63.3889C309.307 46.3889 294.14 15.8889 289.64 10.3889C287.813 8.1565 279.14 1.88894 275.64 1.38893C274.14 0.888968 224.218 -1.64039 212.14 2.88896C200.14 7.38895 184.64 34.8889 182.64 38.8889C181.04 42.0889 182.473 45.3889 183.14 46.8889C188.473 57.0556 200.64 77.3889 205.64 83.8889C210.644 90.3942 218.927 89.1267 222.64 83.3889C228.14 74.8889 256.74 28.0889 261.14 20.8889C265.54 13.6889 274.14 16.3889 276.14 20.8889C282.807 33.3889 296.84 59.3889 299.64 63.3889C302.44 67.3889 303.14 70.8889 301.14 75.8889Z",
        "M17.9815 110C36.9815 84.5 64.9815 36 70.9815 29.5C74.5 24.5 78.9112 19.5825 82 20.5C89.5 20.5 110.513 55.5193 113.5 60C114.5 61.5 129.833 25.8333 134 0H87.9815C75.5751 0 62.4815 10.8333 58.9815 16.5C45.1482 38.5 15.3815 85.5 6.98154 97.5C-1.41846 109.5 -0.518463 119.167 0.981537 122.5C9.81487 139.5 24.9815 170 29.4815 175.5C31.3081 177.732 39.9815 184 43.4815 184.5C44.9815 185 94.9033 187.529 106.982 183C118.982 178.5 134.482 151 136.482 147C138.082 143.8 136.648 140.5 135.982 139C130.648 128.833 118.482 108.5 113.482 102C108.477 95.4947 100.194 96.7623 96.4815 102.5C90.9818 111 62.3844 157.795 57.9822 164.999L57.9815 165C53.5815 172.2 44.9815 169.5 42.9815 165C36.3149 152.5 22.2815 126.5 19.4815 122.5C16.6815 118.5 15.9815 115 17.9815 110Z",
    ];

    /** Fills every empty <svg class="mark"> on the page. */
    const drawMarks = () => {
        for (const svg of root.document.querySelectorAll("svg.mark")) {
            svg.setAttribute("viewBox", "0 0 320 187");
            svg.setAttribute("aria-hidden", "true");
            svg.innerHTML = MARK.map((d) => `<path d="${d}"/>`).join("");
        }
    };

    const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const toGamma = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

    const hexToOklab = (hex) => {
        const [r, g, b] = [1, 3, 5].map((i) => toLinear(Number.parseInt(hex.slice(i, i + 2), 16) / 255));
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

        return [
            0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
        ];
    };

    const oklabToRgb = ([L, A, B]) => {
        const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
        const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
        const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;

        return [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ].map((c) => 255 * toGamma(Math.min(1, Math.max(0, c))));
    };

    /** 1024 colours, mixed in OKLab so the midpoints never go grey. */
    const RAMP = (() => {
        const stops = STOPS.map(([at, hex]) => [at, hexToOklab(hex)]);
        const ramp = new Float32Array(1024 * 3);

        for (let i = 0; i < 1024; i += 1) {
            const t = i / 1023;
            let j = 1;

            while (j < stops.length - 1 && stops[j][0] < t) {
                j += 1;
            }

            const [t0, a] = stops[j - 1];
            const [t1, b] = stops[j];
            const f = (t - t0) / (t1 - t0);

            ramp.set(oklabToRgb(a.map((v, n) => v + (b[n] - v) * f)), i * 3);
        }

        return ramp;
    })();

    const smooth = (a, b, x) => {
        const t = Math.min(1, Math.max(0, (x - a) / (b - a)));

        return t * t * (3 - 2 * t);
    };

    /** Between -0.5 and 0.5. Grain has a fixed physical size, so it looks the same on a 1x and a 2x screen. */
    const noise = (px, py, scale) => {
        const cell = Math.max(1, scale * 0.75);
        const [x, y] = [Math.floor(px / cell), Math.floor(py / cell)];
        let h = Math.imul(x, 374761393) ^ Math.imul(y, 668265263) ^ Math.imul(7, 1274126177);

        h = Math.imul(h ^ (h >>> 13), 1274126177);

        return ((h ^ (h >>> 16)) >>> 0) / 4294967295 - 0.5;
    };

    /** Where a slat dissolves it breaks into dots, like ink running out, instead of a soft blur. */
    const runOut = (ink, n) => Math.min(1, Math.max(0, ink + n * 3.6 * ink * (1 - ink)));

    const paint = (canvas, slats, scale = root.devicePixelRatio) => {
        const width = Math.round(canvas.clientWidth * scale);
        const height = Math.round(canvas.clientHeight * scale);

        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext("2d");
        const image = context.createImageData(width, height);
        const weight = new Float32Array(width);
        const row = new Float32Array(width * 3);

        for (let py = 0; py < height; py += 1) {
            const y = (py + 0.5) / scale;

            weight.fill(0);
            row.fill(0);

            for (const slat of slats) {
                const t = (y - slat.top) / slat.len;

                if (t <= -0.1 || t >= 1.1) {
                    continue;
                }

                const left = (slat.x - LEAN * y) * scale;
                const right = left + slat.w * scale;
                const from = Math.max(0, Math.floor(left));
                const to = Math.min(width - 1, Math.ceil(right));
                const fade = smooth(-0.04, 0.2, t) * (1 - smooth(0.86, 1.02, t));

                for (let px = from; px <= to; px += 1) {
                    const cover = Math.min(1, px + 1 - left, right - px, slat.w * scale);

                    if (cover <= 0) {
                        continue;
                    }

                    const n = noise(px, py, scale);
                    const dissolve = runOut(fade, n);
                    const alpha = cover * dissolve;
                    const index = Math.min(1023, Math.max(0, Math.round((t + n * 0.035) * 1023))) * 3;
                    const light = n * 34;

                    row[px * 3] += (RAMP[index] + light) * alpha;
                    row[px * 3 + 1] += (RAMP[index + 1] + light) * alpha;
                    row[px * 3 + 2] += (RAMP[index + 2] + light) * alpha;
                    weight[px] += alpha;
                }
            }

            for (let px = 0; px < width; px += 1) {
                const w = weight[px];

                if (w > 0) {
                    const at = (py * width + px) * 4;

                    image.data[at] = row[px * 3] / w;
                    image.data[at + 1] = row[px * 3 + 1] / w;
                    image.data[at + 2] = row[px * 3 + 2] / w;
                    image.data[at + 3] = Math.min(1, w) * 255;
                }
            }
        }

        context.putImageData(image, 0, 0);
    };

    /**
     * Slats that open from a hairline to a full band, left to right.
     * `rise` is how far the last band climbs above the first; `curve` above 1 holds the climb back until late.
     */
    const opening = ({ count = 12, curve = 2, gap = 0.72, len, lenEnd = len, power = 1.7, rise = 0, start, top, width }) => {
        const steps = Array.from({ length: count }, (_, i) => 0.12 + ((i + 1) / count) ** power);
        const total = steps.reduce((sum, step) => sum + step, 0);
        let x = start;

        return steps.map((step, i) => {
            const pitch = (step / total) * width;
            const p = i / (count - 1);
            const slat = {
                len: len + (lenEnd - len) * p,
                top: top - rise * p ** curve,
                w: Math.max(1.5, pitch * (1 - gap * (1 - p) ** 1.5)),
                x,
            };

            x += pitch;

            return slat;
        });
    };

    /** Cuts a painted canvas into equal rows with a clear gap under each. */
    const cutRows = (canvas, { count, gap }) => {
        const context = canvas.getContext("2d");
        const scale = canvas.height / canvas.clientHeight;
        const row = canvas.clientHeight / count;

        for (let i = 1; i <= count; i += 1) {
            context.clearRect(0, (i * row - gap) * scale, canvas.width, gap * scale);
        }
    };

    /** The colour at a position of the spectrum, 0 violet to 1 red, as a CSS colour. */
    const colourAt = (t) => {
        const at = Math.round(t * 1023) * 3;

        return `rgb(${RAMP[at]} ${RAMP[at + 1]} ${RAMP[at + 2]})`;
    };

    /**
     * The beam: seven slats side by side, hairline to full, violet to red. `at` is the middle of a slat, measured from
     * the beam's violet edge. BEAM_WIDTH is the whole beam.
     */
    const { BEAM, BEAM_WIDTH } = (() => {
        const widths = [2, 4, 6, 9, 12, 16, 21];
        const gaps = [7, 6, 5, 4, 3, 2];
        let edge = 0;

        const slats = widths.map((w, i) => {
            const slat = { at: edge + w / 2, colour: colourAt(0.24 + (i / 6) * 0.63), w };

            edge += w + (gaps[i] ?? 0);

            return slat;
        });

        return { BEAM: slats, BEAM_WIDTH: edge };
    })();

    /** A line parallel to `points`, `distance` to the left of its direction of travel. Corners stay sharp. */
    const parallel = (points, distance) => {
        const sides = points.slice(1).map(([x1, y1], i) => {
            const [x0, y0] = points[i];
            const length = Math.hypot(x1 - x0, y1 - y0);
            const [dx, dy] = [(x1 - x0) / length, (y1 - y0) / length];

            return { dx, dy, x: x0 + dy * distance, y: y0 - dx * distance };
        });
        const last = sides.at(-1);
        const [endX, endY] = points.at(-1);

        return [
            [sides[0].x, sides[0].y],
            ...sides.slice(1).map((side, i) => {
                const before = sides[i];
                const along = ((side.x - before.x) * side.dy - (side.y - before.y) * side.dx) / (before.dx * side.dy - before.dy * side.dx);

                return [before.x + before.dx * along, before.y + before.dy * along];
            }),
            [endX + last.dy * distance, endY - last.dx * distance],
        ];
    };

    /** Prints grain over everything already drawn. `ink(x, y)` below 1 makes that spot run out of ink. */
    const print = (canvas, { ink = () => 1, scale = root.devicePixelRatio } = {}) => {
        const { height, width } = canvas;
        const context = canvas.getContext("2d");
        const image = context.getImageData(0, 0, width, height);

        for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
                const at = (y * width + x) * 4;

                if (image.data[at + 3] === 0) {
                    continue;
                }

                const n = noise(x, y, scale);
                const left = ink(x / scale, y / scale);

                image.data[at] += n * 34;
                image.data[at + 1] += n * 34;
                image.data[at + 2] += n * 34;
                image.data[at + 3] *= runOut(left, n);
            }
        }

        context.putImageData(image, 0, 0);
    };

    /** Draws one line per slat of the beam, with hard corners. `cut` slants the level end of every slat at x; `side` says which way the slat ends, -1 left or 1 right. */
    const paintBeam = (canvas, lines, { cut, ink, scale = root.devicePixelRatio } = {}) => {
        canvas.width = Math.round(canvas.clientWidth * scale);
        canvas.height = Math.round(canvas.clientHeight * scale);

        const context = canvas.getContext("2d");

        context.scale(scale, scale);
        context.lineJoin = "miter";

        lines.forEach((points, i) => {
            const { colour, w } = BEAM[i];

            context.strokeStyle = colour;
            context.lineWidth = w;
            context.beginPath();
            points.forEach(([x, y]) => context.lineTo(x, y));
            context.stroke();

            if (cut) {
                const { side, x } = cut;
                const [, y] = [points[0], points.at(-1)].sort((a, b) => side * (b[0] - a[0]))[0];
                const half = w / 2 + 1;

                context.globalCompositeOperation = "destination-out";
                context.beginPath();
                context.moveTo(x + LEAN * half, y - half);
                context.lineTo(x - LEAN * half, y + half);
                context.lineTo(x + side * 40, y + half);
                context.lineTo(x + side * 40, y - half);
                context.fill();
                context.globalCompositeOperation = "source-over";
            }
        });
        print(canvas, { ink, scale });
    };

    root.NeoreSpectrum = { BEAM, BEAM_WIDTH, cutRows, drawMarks, LEAN, MARK, opening, paint, paintBeam, parallel, smooth, STOPS };
})(globalThis);
