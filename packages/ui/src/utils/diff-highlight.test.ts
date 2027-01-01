import { describe, expect, it } from "vitest";

import { CODE_THEME_NAMES, resolveCodeTheme } from "./code-highlight-themes";
import type { DiffLineTokens } from "./diff-highlight";
import { contrastRatio, DIFF_HIGHLIGHT_LIMITS, highlightDiff, languageOfPath, readableOnDiff } from "./diff-highlight";

const THEMES: [string, string] = ["github-light", "github-dark"];

const run = (lines: ReadonlyArray<string>, path?: string) => highlightDiff(lines.join("\n"), path, THEMES);
const colorOf = (tokens: DiffLineTokens, value: string) => tokens?.find((token) => token.value.includes(value))?.style;
const COMMENT = colorOf(run(["@@ -0,0 +1 @@", "+// note"], "a.ts")[1], "note");
const KEYWORD = colorOf(run(["@@ -0,0 +1 @@", "+const a = 1;"], "a.ts")[1], "const");

/** A hunk that adds `lines`. */
const added = (lines: ReadonlyArray<string>) => [`@@ -0,0 +1,${String(lines.length)} @@`, ...lines.map((line) => `+${line}`)];

describe(highlightDiff, () => {
    it("reads each side of a hunk as one block, so a comment opened on one side does not reach the other", () => {
        const tokens = run(["@@ -1,3 +1,4 @@", "-const before = 1;", "+/* first", "+const inside = 2;", "+*/", " const after = 3;"], "src/a.ts");

        expect(COMMENT).toBeDefined();
        expect(KEYWORD).not.toStrictEqual(COMMENT);
        expect(colorOf(tokens[1], "const")).toStrictEqual(KEYWORD);
        expect(colorOf(tokens[2], "first")).toStrictEqual(COMMENT);
        expect(colorOf(tokens[3], "inside")).toStrictEqual(COMMENT);
        expect(colorOf(tokens[5], "const")).toStrictEqual(KEYWORD);
    });

    it("keeps every line's text", () => {
        const lines = [
            "diff --git a/a.ts b/a.ts",
            "--- a/a.ts",
            "+++ b/a.ts",
            "@@ -1,5 +1,5 @@ export const x",
            " const s = `one",
            "",
            "-\ttwo <b>&amp;</b>  ",
            "+\ttwo\r",
            String.raw`\ No newline at end of file`,
            " three`;",
            "-+",
            "+-",
        ];

        for (const [index, tokens] of run(lines).entries()) {
            if (tokens !== undefined) {
                expect([lines[index]?.slice(0, 1), ...tokens.map((token) => token.value)].join("")).toBe(lines[index]);
            }
        }

        expect(run(lines).map((tokens) => tokens !== undefined)).toStrictEqual([false, false, false, false, true, false, true, true, false, true, true, true]);
    });

    it("takes the language from each file's headers, and a removed `-- comment` for a line of the hunk", () => {
        const tokens = run([
            "--- a/q.sql",
            "+++ b/q.sql",
            "@@ -1,2 +1 @@",
            "--- drop me",
            " select 1;",
            "--- a/old.ts",
            "+++ /dev/null",
            "@@ -1 +0,0 @@",
            "-const a = 1;",
            "--- a/n.unknown",
            "+++ b/n.unknown",
            "@@ -0,0 +1 @@",
            "+const a = 1;",
        ]);

        expect(colorOf(tokens[3], "drop me")).toStrictEqual(COMMENT);
        expect(colorOf(tokens[8], "const")).toStrictEqual(KEYWORD);
        expect(tokens[12]).toBeUndefined();
    });

    // Each of these makes the tokenizer slow; the lines before it keep their colours.
    it.each([
        ["a very long line", ["x".repeat(DIFF_HIGHLIGHT_LIMITS.lineChars + 1)]],
        ["a long run of blanks", [" ".repeat(DIFF_HIGHLIGHT_LIMITS.blankRun + 1)]],
        ["a long run of blank lines", "\n".repeat(DIFF_HIGHLIGHT_LIMITS.blankRun).split("\n")],
        ["deep nesting", ["`${".repeat(DIFF_HIGHLIGHT_LIMITS.nesting + 1)]],
        ["templates nested behind a quoted brace", Array.from({ length: 5 }, () => ["`", "$", '{"}"+'].join("").repeat(50))],
        ["a block that is too large", Array.from({ length: 500 }, () => "x".repeat(100))],
    ])("stops a block at %s", (_name, bad) => {
        const tokens = run(added(["const a = 1;", ...bad, "const b = 2;"]), "a.ts");

        expect(colorOf(tokens[1], "const")).toStrictEqual(KEYWORD);
        expect(tokens.at(-1)).toBeUndefined();
    });

    it("draws a block that the tokenizer fails on as plain text", () => {
        const tokens = highlightDiff(added(["const a = 1;"]).join("\n"), "a.ts", THEMES, () => {
            throw new RangeError("Maximum call stack size exceeded");
        });

        expect(tokens).toStrictEqual([undefined, undefined]);
    });

    it("stops colouring at the most pieces a patch can have", () => {
        const hunk = added(Array.from({ length: 500 }, (_, index) => `let a${String(index)}`)).join("\n");
        const tokens = highlightDiff(`${hunk}\n`.repeat(9), "a.ts", THEMES);

        expect(tokens.filter((line) => line !== undefined)).toHaveLength(DIFF_HIGHLIGHT_LIMITS.patchTokens);
    });

    it("keeps a line plain when its tokens do not say exactly what the patch says", () => {
        const patch = added(["const a = 1;", "const b = 2;", "const c = 3;", "const d = 4;"]).join("\n");
        const tokens = highlightDiff(patch, "a.ts", THEMES, () => [{ className: "keyword", value: "const" }, { value: " a = 1;\nconst b = ;\nconst c = 3;" }]);

        expect(tokens.map((line) => line !== undefined)).toStrictEqual([false, true, false, true, false]);
    });

    // With the JSX grammar this does not end: its time doubles with every tag that is not closed.
    it.each(["a.tsx", "a.jsx", "a.md"])("reads nested tags that do not close in %s without a JSX grammar", (path) => {
        const fence = path.endsWith(".md") ? "```tsx" : "";
        const tokens = run(added([fence, "<a b=".repeat(90), "<a b=".repeat(90)]), path);

        expect(
            tokens
                .at(-1)
                ?.map((token) => token.value)
                .join(""),
        ).toBe("<a b=".repeat(90));
    });
});

describe(languageOfPath, () => {
    it.each([
        ["src/a.tsx", "tsx"],
        ["src/a.mts", "ts"],
        ["Dockerfile", "dockerfile"],
        ["docker/Dockerfile.dev", "dockerfile"],
        ["Makefile", "makefile"],
        [".env.local", "env"],
        ["notes.txt", undefined],
        ["LICENSE", undefined],
        ["a.constructor", undefined],
        ["", undefined],
    ])("reads %s as %s", (path, language) => {
        expect(languageOfPath(path)).toBe(language);
    });
});

describe(readableOnDiff, () => {
    const mix = (top: string, alpha: number, bottom: string) =>
        `#${[1, 3, 5]
            .map((at) => {
                const [over, under] = [top, bottom].map((hex) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number];

                return Math.round(over * alpha + under * (1 - alpha))
                    .toString(16)
                    .padStart(2, "0");
            })
            .join("")}`;
    // The surfaces the diffs sit on (`global.css`): the code surface, a flat card, and `bg-muted/40` over the page or a dialog.
    const surfaces = { dark: ["#08090a", "#1d2024", mix("#23262b", 0.4, "#1a1c20")], light: ["#ffffff", mix("#e9e9e6", 0.4, "#f4f4f2")] };
    const accent = { dark: "#f4f4f2", light: "#0e0f11" };
    const card = { dark: "#1d2024", light: "#ffffff" };
    // `--success` and `--destructive` of each mode, as hex.
    const tintsOf = { dark: ["#00bc7d", "#ff877f"], light: ["#00bc7d", "#c20011"] };

    it.each(CODE_THEME_NAMES)("keeps every colour of %s at 4.5:1 on plain, tinted and selected lines", (name) => {
        const theme = resolveCodeTheme(name, "dark");
        const { type } = theme;
        const tints = tintsOf[type];
        const backgrounds = [
            ...surfaces[type],
            ...surfaces[type].flatMap((surface) => tints.map((tint) => mix(tint, 0.1, surface))),
            ...[card[type], ...tints.map((tint) => mix(tint, 0.1, card[type]))].map((row) => mix(accent[type], 0.1, row)),
        ];

        for (const color of [theme.foreground, ...Object.values(theme.tokens)]) {
            const readable = readableOnDiff(color, type);

            expect(Math.min(...backgrounds.map((background) => contrastRatio(readable, background)))).toBeGreaterThanOrEqual(4.5);
        }
    });
});
