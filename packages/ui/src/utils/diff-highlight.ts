import type { CSSProperties } from "react";

import { resolveCodeTheme } from "./code-highlight-themes";
import { resolveLanguage, tokenizeUntrusted } from "./code-highlighter";

/** A piece of a diff line. Without a style it takes the row's own text colour. */
export interface DiffToken {
    style?: CSSProperties;
    value: string;
}

/** A line's code in tokens, without its leading `+`, `-` or space. `undefined` for a line that is drawn as plain text. */
export type DiffLineTokens = ReadonlyArray<DiffToken> | undefined;

/**
 * A patch is untrusted, and the tokenizer's time can grow with the square or the cube of some inputs (a long run of blanks in CSS, nested
 * template literals in TypeScript, unclosed `[` in Markdown). It cannot be interrupted, so each block stops before the first line that breaks a
 * limit, and the rest of that block stays plain.
 */
export const DIFF_HIGHLIGHT_LIMITS = {
    blankRun: 48,
    blockChars: 15_000,
    /** `${` in a block, counted whether they nest or not: a `}` in a string or a comment hides nesting from `nesting`. */
    interpolations: 200,
    lineChars: 500,
    /** Open brackets of any kind. */
    nesting: 50,
    patchChars: 100_000,
    patchLines: 5000,
    /** No new block starts after this much time. */
    patchMs: 200,
    /** Coloured pieces. Each is an element, and drawing them takes longer than finding them. */
    patchTokens: 4000,
} as const;

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;
const FILE_HEADER = /^(?:---|\+\+\+) (.+)$/u;
const OPENING_BRACKETS = "{[(";
const CLOSING_BRACKETS = "}])";

const LANGUAGE_BY_NAME: ReadonlyMap<string, string> = new Map([
    ["cmakelists.txt", "cmake"],
    ["gemfile", "ruby"],
    ["gnumakefile", "makefile"],
    ["rakefile", "ruby"],
]);

const LANGUAGE_BY_EXTENSION: ReadonlyMap<string, string> = new Map([
    ["csproj", "xml"],
    ["cts", "ts"],
    ["gradle", "groovy"],
    ["mts", "ts"],
    ["plist", "xml"],
    ["webmanifest", "json"],
]);

/** The highlighter's language for a file name, `undefined` when it has none (the file is drawn as plain text). */
export const languageOfPath = (path: string): string | undefined => {
    const name = (path.split("/").at(-1) ?? "").toLowerCase();
    const dot = name.lastIndexOf(".");
    const extension = dot === -1 ? name : name.slice(dot + 1);
    const [stem = ""] = name.split(".", 1);
    const candidate =
        LANGUAGE_BY_NAME.get(name) ??
        LANGUAGE_BY_EXTENSION.get(extension) ??
        (stem === "dockerfile" || stem === "makefile" ? stem : undefined) ??
        (name.startsWith(".env") ? "env" : extension);
    const language = resolveLanguage(candidate);

    return language === "plaintext" ? undefined : language;
};

/** The path in a `---` or `+++` line, which can be quoted and followed by a tab and a date. */
const headerPath = (text: string): string => {
    const [path = ""] = text.split("\t", 1);

    return path.endsWith('"') ? path.slice(0, -1) : path;
};

type Rgb = [number, number, number];

const toRgb = (hex: string): Rgb => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16)) as Rgb;

const luminance = (color: Rgb): number => {
    const [red, green, blue] = color.map((channel) => {
        const value = channel / 255;

        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    }) as Rgb;

    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

/** WCAG contrast ratio of two `#rrggbb` colours. */
export const contrastRatio = (left: string, right: string): number => {
    const [darker, lighter] = [luminance(toRgb(left)), luminance(toRgb(right))].toSorted((a, b) => a - b) as [number, number];

    return (lighter + 0.05) / (darker + 0.05);
};

/**
 * The hardest background a diff line sits on in each mode: a selected added or removed line, which has 10% of
 * the default accent over its tint.
 */
const HARDEST_BACKGROUND = { dark: "#324543", light: "#e7d3d8" } as const;
const MIN_CONTRAST = 4.5;

/**
 * A theme's colour, moved towards black (light mode) or white (dark mode) only as far as it needs to be readable on a diff line.
 * Most themes have colours under 4.5:1 even without a tint, so a softer tint alone cannot fix them.
 */
export const readableOnDiff = (color: string, mode: "dark" | "light"): string => {
    const background = HARDEST_BACKGROUND[mode];
    const end = mode === "dark" ? 255 : 0;
    const from = toRgb(color);
    let result = color;

    for (let step = 1; step <= 20 && contrastRatio(result, background) < MIN_CONTRAST; step += 1) {
        result = `#${from
            .map((channel) =>
                Math.round(channel + ((end - channel) * step) / 20)
                    .toString(16)
                    .padStart(2, "0"),
            )
            .join("")}`;
    }

    return result;
};

/** The style of each token class, as the two variables `DiffLineContent` reads. */
const createStyles = ([lightName, darkName]: readonly [string, string]): ((className: string) => CSSProperties) => {
    const light = resolveCodeTheme(lightName, "light");
    const dark = resolveCodeTheme(darkName, "dark");
    const styles = new Map<string, CSSProperties>();

    return (className) => {
        let style = styles.get(className);

        if (style === undefined) {
            const key = className as keyof typeof light.tokens;

            style = {
                "--diff-token": readableOnDiff(light.tokens[key] ?? light.foreground, "light"),
                "--diff-token-dark": readableOnDiff(dark.tokens[key] ?? dark.foreground, "dark"),
            } as CSSProperties;
            styles.set(className, style);
        }

        return style;
    };
};

interface SideLine {
    code: string;
    /** The line's position in the patch. */
    index: number;
}

/** The tokenizer recurses, so a crafted line can overflow its stack: that block is plain text, and the diff is still drawn. */
const tokenizeBlock = (tokenize: typeof tokenizeUntrusted, code: string, language: string): ReturnType<typeof tokenizeUntrusted> | undefined => {
    try {
        return tokenize(code, language);
    } catch {
        return undefined;
    }
};

/** The lines from the start of a side that keep within the limits. */
const safePrefix = (side: ReadonlyArray<SideLine>): ReadonlyArray<SideLine> => {
    let blanks = 0;
    let chars = 0;
    let depth = 0;
    let interpolations = 0;

    for (const [position, { code }] of side.entries()) {
        chars += code.length + 1;
        interpolations += code.split("${").length - 1;

        if (
            chars > DIFF_HIGHLIGHT_LIMITS.blockChars ||
            code.length > DIFF_HIGHLIGHT_LIMITS.lineChars ||
            interpolations > DIFF_HIGHLIGHT_LIMITS.interpolations
        ) {
            return side.slice(0, position);
        }

        const text = `${code}\n`;

        for (const character of text) {
            blanks = character.trim() === "" ? blanks + 1 : 0;

            if (OPENING_BRACKETS.includes(character)) {
                depth += 1;
            } else if (depth > 0 && CLOSING_BRACKETS.includes(character)) {
                depth -= 1;
            }

            if (blanks > DIFF_HIGHLIGHT_LIMITS.blankRun || depth > DIFF_HIGHLIGHT_LIMITS.nesting) {
                return side.slice(0, position);
            }
        }
    }

    return side;
};

/**
 * Tokens for each line of a unified patch, by the line's position in `patch.split("\n")`.
 *
 * A hunk's old side (context and removed lines) and new side (context and added lines) are each read as one block, so a comment or a string
 * that spans lines is coloured on all of them. The language comes from `path`, or from the file headers of a patch with several files.
 * What is a hunk's line is decided by the counts in its header, so a removed `-- comment` is not taken for a file header.
 */
export const highlightDiff = (
    patch: string,
    path: string | undefined,
    themes: readonly [string, string],
    tokenize: typeof tokenizeUntrusted = tokenizeUntrusted,
): ReadonlyArray<DiffLineTokens> => {
    const lines = patch.split("\n", DIFF_HIGHLIGHT_LIMITS.patchLines);
    const result = Array.from<DiffLineTokens>({ length: lines.length });
    const styleOf = createStyles(themes);
    const deadline = performance.now() + DIFF_HIGHLIGHT_LIMITS.patchMs;
    let charsLeft: number = DIFF_HIGHLIGHT_LIMITS.patchChars;
    let tokensLeft: number = DIFF_HIGHLIGHT_LIMITS.patchTokens;
    let language = path === undefined ? undefined : languageOfPath(path);
    let oldLeft = 0;
    let newLeft = 0;
    let oldSide: SideLine[] = [];
    let newSide: SideLine[] = [];

    /** Colours the lines of a side that start with one of `signs`. */
    const highlightSide = (side: ReadonlyArray<SideLine>, signs: string): void => {
        const block = safePrefix(side);
        const code = block.map((line) => line.code).join("\n");

        if (language === undefined || code === "" || code.length > charsLeft || tokensLeft <= 0 || performance.now() > deadline) {
            return;
        }

        charsLeft -= code.length;

        const tokens = tokenizeBlock(tokenize, code, language);

        if (tokens === undefined) {
            return;
        }

        const tokenLines: DiffToken[][] = [[]];

        for (const { className, value } of tokens) {
            const parts = value.split("\n");

            for (const [position, part] of parts.entries()) {
                if (position > 0) {
                    tokenLines.push([]);
                }

                if (part !== "") {
                    tokenLines.at(-1)?.push(className === undefined ? { value: part } : { style: styleOf(className), value: part });
                }
            }
        }

        for (const [position, line] of block.entries()) {
            const lineTokens = tokenLines[position];
            // The tokens are drawn in place of the line, so they must say exactly what the patch says.
            const isExact = lineTokens?.map((token) => token.value).join("") === line.code;

            const sign = lines[line.index]?.slice(0, 1);

            // A context line whose leading space was stripped has no sign to put back.
            if (tokensLeft > 0 && isExact && sign && signs.includes(sign)) {
                result[line.index] = lineTokens;
                tokensLeft -= lineTokens?.filter((token) => token.style !== undefined).length ?? 0;
            }
        }
    };

    const finishHunk = (): void => {
        // A context line is on both sides and takes its tokens from the new one.
        if (oldSide.some(({ index }) => lines[index]?.startsWith("-"))) {
            highlightSide(oldSide, "-");
        }

        highlightSide(newSide, "+ ");
        oldSide = [];
        newSide = [];
        oldLeft = 0;
        newLeft = 0;
    };

    for (const [index, text] of lines.entries()) {
        if (oldLeft > 0 || newLeft > 0) {
            const line = { code: text.slice(1), index };

            if (text.startsWith("+")) {
                newSide.push(line);
                newLeft -= 1;
            } else if (text.startsWith("-")) {
                oldSide.push(line);
                oldLeft -= 1;
            } else if (!text.startsWith("\\")) {
                oldSide.push(line);
                newSide.push(line);
                oldLeft -= 1;
                newLeft -= 1;
            }

            continue;
        }

        const hunk = HUNK_HEADER.exec(text);
        const header = hunk ? null : FILE_HEADER.exec(text);

        if (hunk) {
            finishHunk();
            oldLeft = Number(hunk[1] ?? 1);
            newLeft = Number(hunk[2] ?? 1);
        } else if (header?.[1] !== undefined && header[1] !== "/dev/null") {
            finishHunk();
            language = languageOfPath(headerPath(header[1]));
        }
    }

    finishHunk();

    return result;
};
