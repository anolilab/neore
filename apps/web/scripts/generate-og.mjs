/**
 * Build-time OG image generator.
 *
 * Generates a static 1200×630 PNG at public/og.png using @vercel/og (Node.js
 * build, reads resvg.wasm from the filesystem — no Cloudflare Workers WASM
 * concerns). Runs before `vite build` so Vite copies the file to dist/client.
 *
 * The brand's beam on paper, beside the main page's headline (`DESIGN.md`).
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const WIDTH = 1200;
const HEIGHT = 630;
const INK = "#0e0f11";
const CANVAS = "#f4f4f2";
/** The slope of the N in the logo, as `LEAN` in `landing-chat/beam-geometry.ts`. */
const LEAN = 0.65;
/** Each colour of the spectrum and how wide its slat is. The last one runs off the edge. */
const SLATS = [
    ["#3a14b8", 74],
    ["#2f6df2", 62],
    ["#4fdcf0", 56],
    ["#6df09a", 52],
    ["#f2e04e", 52],
    ["#f79a2e", 56],
    ["#e8365c", 400],
];
/** Where the first slat starts, at half the height. */
const BEAM_START = 925;

// ─── Fonts ───────────────────────────────────────────────────────────────────
// Read directly from the installed geist npm package — no network required.
const geistSemiBold = readFileSync(join(__dirname, "../node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf"));

// ─── Art ─────────────────────────────────────────────────────────────────────
const toDataUri = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

const logo = toDataUri(readFileSync(join(__dirname, "../src/assets/logo/neore.svg"), "utf8").replaceAll("current-color", INK));

const offset = (LEAN * HEIGHT) / 2;
let x = BEAM_START;
const slats = SLATS.map(([colour, width]) => {
    const [start, end] = [x, x + width + 1];

    x += width;

    return `<polygon fill="${colour}" points="${start + offset},0 ${end + offset},0 ${end - offset},${HEIGHT} ${start - offset},${HEIGHT}"/>`;
});
const beam = toDataUri(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">${slats.join("")}</svg>`);

// ─── Element tree ────────────────────────────────────────────────────────────
// Plain objects accepted by satori (via @vercel/og). No JSX required.
const line = (children) => {
    return { props: { children, style: { display: "flex" } }, type: "div" };
};

const element = {
    props: {
        children: [
            { props: { height: HEIGHT, src: beam, style: { left: 0, position: "absolute", top: 0 }, width: WIDTH }, type: "img" },
            {
                props: {
                    children: [{ props: { height: 34, src: logo, width: 58 }, type: "img" }, line("Neore")],
                    style: { alignItems: "center", display: "flex", fontSize: "38px", gap: "16px", letterSpacing: "-1.4px" },
                },
                type: "div",
            },
            {
                props: {
                    children: [line("Many models."), line("One chat.")],
                    style: { display: "flex", flexDirection: "column", fontSize: "112px", letterSpacing: "-6.2px", lineHeight: 0.96 },
                },
                type: "div",
            },
        ],
        style: {
            background: CANVAS,
            boxSizing: "border-box",
            color: INK,
            display: "flex",
            flexDirection: "column",
            fontFamily: "Geist",
            fontWeight: 600,
            height: `${HEIGHT}px`,
            justifyContent: "space-between",
            padding: "64px 68px",
            width: `${WIDTH}px`,
        },
    },
    type: "div",
};

// ─── Generate ─────────────────────────────────────────────────────────────────
// Dynamic import so Node resolves @vercel/og's "node" export condition.
const { ImageResponse } = await import("@vercel/og");

const response = new ImageResponse(element, {
    debug: false,
    fonts: [{ data: geistSemiBold.buffer, name: "Geist", style: "normal", weight: 600 }],
    height: HEIGHT,
    width: WIDTH,
});

const buffer = Buffer.from(await response.arrayBuffer());
const outputPath = join(__dirname, "../public/og.png");

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, buffer);

console.log(`✓ OG image written to public/og.png (${(buffer.length / 1024).toFixed(1)} kB)`);
