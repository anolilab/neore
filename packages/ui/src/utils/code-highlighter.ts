import type { LanguageDefinition } from "@tanstack/highlight/core";
import { createHighlighter } from "@tanstack/highlight/core";
import * as languages from "@tanstack/highlight/languages";
import type { CodeHighlighterPlugin, HighlightOptions } from "streamdown";

import { resolveCodeTheme } from "./code-highlight-themes";
import { jsxSafeLength } from "./jsx-safe-length";

// Streamdown exports the plugin and its options, not the shapes it returns.
type HighlightResult = NonNullable<ReturnType<CodeHighlighterPlugin["highlight"]>>;
type HighlightToken = HighlightResult["tokens"][number][number];

/**
 * Streamdown's code-block highlighter, on TanStack Highlight instead of Shiki.
 *
 * Shiki's bundle is every grammar and theme it ships (~230 languages, 8 MiB of source in
 * the server build alone) behind one `import()` each; this is 79 grammars in ~28 KB gzipped. The
 * trade is coverage and precision: it is "a deliberately small docs highlighter", not a
 * TextMate engine, so a language it does not know renders as plain text, which Streamdown
 * does for any `supportsLanguage` that answers `false`.
 *
 * Streamdown reads a token's `color` as the light colour and `--shiki-dark` from its
 * `htmlStyle` as the dark one (the root's from `rootStyle`), and switches with `dark:`
 * classes. Emitting that same shape keeps dark mode, the Appearance picker and stored
 * preferences working with no CSS of ours.
 *
 * Synchronous, so the callback is never used, and SSR renders highlighted code where
 * Shiki answered `null` until its grammar had loaded.
 */

/**
 * The JSX grammars read a tag that does not close again from every tag inside it, so their time doubles with each one: 20 tags that never
 * close take a second, and 3,000 characters can hold the page for minutes. Each is given the text up to the third tag that may not close
 * (`jsxSafeLength`, on the exact text it receives, so also a Markdown fence) and TypeScript's grammar reads the rest: tags and attributes
 * lose their colours there, and words in JSX text can be coloured as code.
 */
const JSX_LANGUAGES: ReadonlySet<string> = new Set(["jsx", "tsrx", "tsx"]);

const readJsxSafely = (language: LanguageDefinition): LanguageDefinition => {
    return {
        ...language,
        tokenize: (code, context) => {
            const end = jsxSafeLength(code);
            const head = end === 0 ? [] : language.tokenize(code.slice(0, end), context);
            const rest = end === code.length ? [] : languages.ts.tokenize(code.slice(end), context);

            return [
                ...head,
                ...rest.map((range) => {
                    return { ...range, end: range.end + end, start: range.start + end };
                }),
            ];
        },
    };
};

const highlighter = createHighlighter({
    fallbackLanguage: "plaintext",
    languages: Object.values(languages).map((language) => (JSX_LANGUAGES.has(language.name) ? readJsxSafely(language) : language)),
});

const SUPPORTED: ReadonlySet<string> = new Set(highlighter.listLanguages());

/** Aliases the highlighter does not know but a grammar it has covers well enough. */
const EXTRA_ALIASES: Readonly<Record<string, string>> = {
    c: "cpp",
    cc: "cpp",
    cjs: "js",
    cxx: "cpp",
    docker: "dockerfile",
    h: "cpp",
    hpp: "cpp",
    ini: "toml",
    jsonl: "json",
    mjs: "js",
    node: "js",
    properties: "toml",
    shellscript: "shell",
    svg: "html",
    zsh: "shell",
};

const PLAIN_NAMES: ReadonlySet<string> = new Set(["plaintext", "text", "txt"]);

/** The grammar for a language name or alias, `undefined` when there is none. */
export const resolveLanguage = (language: string): string | undefined => {
    const lowered = language.toLowerCase();
    const normalized = highlighter.normalizeLanguage(lowered);

    if (normalized !== "plaintext") {
        return normalized;
    }

    if (PLAIN_NAMES.has(lowered)) {
        return "plaintext";
    }

    const alias = EXTRA_ALIASES[lowered];

    return alias !== undefined && SUPPORTED.has(alias) ? alias : undefined;
};

/** A patch is read as TypeScript in place of the JSX grammars, whatever it holds: its blocks are cut by limits, not by their tags. */
const createUntrustedHighlighter = () =>
    createHighlighter({
        fallbackLanguage: "plaintext",
        languages: Object.values(languages).map((language) => (JSX_LANGUAGES.has(language.name) ? { ...language, tokenize: languages.ts.tokenize } : language)),
    });

// Made on first use: this module loads at startup, in the browser and in the Worker, and most pages show no diff.
const untrusted: { highlighter?: ReturnType<typeof createUntrustedHighlighter> } = {};

const untrustedHighlighter = () => {
    untrusted.highlighter ??= createUntrustedHighlighter();

    return untrusted.highlighter;
};

type TokenList = ReadonlyArray<{ className?: string; value: string }>;

/** Tokenizes text from an untrusted source, without the cache below, which is kept for chat code blocks. `language` comes from `resolveLanguage`. */
export const tokenizeUntrusted = (source: string, language: string): TokenList => untrustedHighlighter().tokenize(source, { lang: language }).tokens;

/**
 * What makes a tokenizer slow, counted over the lines of a block: a long run of blanks (CSS, YAML and most line-based grammars), `${` (nested
 * template literals), comments and brackets that never close (C-like grammars, Markdown links). Their time grows with the square or the cube.
 */
export const TOKENIZER_LIMITS = {
    blankRun: 48,
    /** Block comments opened and not closed. */
    comments: 64,
    /** `${` in a block, counted whether they nest or not: a `}` in a string or a comment hides nesting from `nesting`. */
    interpolations: 200,
    /** Open brackets of any kind. */
    nesting: 50,
} as const;

interface BlockLimits {
    blankRun: number;
    blockChars: number;
    comments: number;
    interpolations: number;
    lineChars: number;
    nesting: number;
}

const OPENING_BRACKETS = "{[(";
const CLOSING_BRACKETS = "}])";

/** Whether a run of blanks or the nesting of brackets goes past its limit in `line`, as its characters are counted into `counters`. */
const exceedsCharacterLimits = (line: string, counters: { blanks: number; depth: number }, limits: BlockLimits): boolean => {
    const text = `${line}\n`;

    for (const character of text) {
        counters.blanks = character.trim() === "" ? counters.blanks + 1 : 0;

        if (OPENING_BRACKETS.includes(character)) {
            counters.depth += 1;
        } else if (counters.depth > 0 && CLOSING_BRACKETS.includes(character)) {
            counters.depth -= 1;
        }

        if (counters.blanks > limits.blankRun || counters.depth > limits.nesting) {
            return true;
        }
    }

    return false;
};

/** How many lines from the start of `lines` keep within the limits; the tokenizer should not be given the line that breaks one, or any after it. */
export const safeLineCount = (lines: ReadonlyArray<string>, limits: BlockLimits): number => {
    const counters = { blanks: 0, depth: 0 };
    let chars = 0;
    let comments = 0;
    let interpolations = 0;

    for (const [position, line] of lines.entries()) {
        chars += line.length + 1;
        comments += line.split("/*").length - line.split("*/").length;
        interpolations += line.split("${").length - 1;

        if (
            chars > limits.blockChars ||
            comments > limits.comments ||
            line.length > limits.lineChars ||
            interpolations > limits.interpolations ||
            exceedsCharacterLimits(line, counters, limits)
        ) {
            return position;
        }
    }

    return lines.length;
};

// A chat block is read in full and is often long, so only a line this long, or a block this long, is cut. HTML and its relatives take the
// square of their length when tags do not close: 20,000 characters took 0.3 s and 32,000 took 0.8 s, where the others stay under 0.25 s.
export const CODE_BLOCK_LIMITS: BlockLimits = { ...TOKENIZER_LIMITS, blockChars: 24_000, lineChars: 2000 };
const MARKUP_BLOCK_LIMITS: BlockLimits = { ...CODE_BLOCK_LIMITS, blockChars: 12_000 };
const MARKUP_LANGUAGES: ReadonlySet<string> = new Set(["ejs", "html", "svelte", "vue"]);

const CACHE_LIMIT = 64;
const cache = new Map<string, HighlightResult>();

const toLines = (
    tokens: ReadonlyArray<{ className?: string; value: string }>,
    color: (className: string | undefined) => string,
    darkColor: (className: string | undefined) => string,
) => {
    const lines: HighlightToken[][] = [[]];

    for (const { className, value } of tokens) {
        const parts = value.split("\n");

        for (const [index, part] of parts.entries()) {
            if (index > 0) {
                lines.push([]);
            }

            if (part !== "") {
                lines.at(-1)?.push({ color: color(className), content: part, htmlStyle: { "--shiki-dark": darkColor(className) } });
            }
        }
    }

    return lines;
};

const readBlock = (text: string, language: string): TokenList => {
    try {
        return text === "" ? [] : highlighter.tokenize(text, { lang: language }).tokens;
    } catch {
        return [{ value: text }];
    }
};

/** The tokens of a block. What the limits cut off stays plain, and so does the block when its grammar fails. */
const tokenizeBlock = (code: string, language: string): TokenList => {
    const lines = code.split("\n");
    const count = safeLineCount(lines, MARKUP_LANGUAGES.has(language) ? MARKUP_BLOCK_LIMITS : CODE_BLOCK_LIMITS);
    const head = count === lines.length ? code : lines.slice(0, count).join("\n");

    return [...readBlock(head, language), ...(head.length < code.length ? [{ value: code.slice(head.length) }] : [])];
};

const highlight = ({ code, isIncomplete, language, themes }: HighlightOptions): HighlightResult | null => {
    const resolved = resolveLanguage(language);

    if (resolved === undefined) {
        return null;
    }

    const key = `${resolved}\u{0}${String(themes[0])}\u{0}${String(themes[1])}\u{0}${code}`;
    const cached = cache.get(key);

    if (cached) {
        return cached;
    }

    const light = resolveCodeTheme(themes[0], "light");
    const dark = resolveCodeTheme(themes[1], "dark");
    const tokens = tokenizeBlock(code, resolved);
    const colorIn = (theme: typeof light) => (className: string | undefined) =>
        theme.tokens[(className ?? "token") as keyof typeof theme.tokens] ?? theme.foreground;

    const result: HighlightResult = {
        bg: light.background,
        fg: light.foreground,
        rootStyle: `--shiki-dark:${dark.foreground};--shiki-dark-bg:${dark.background}`,
        tokens: toLines(tokens, colorIn(light), colorIn(dark)),
    };

    // A streaming block is superseded by its next chunk, so only a finished one is worth keeping.
    if (isIncomplete !== true) {
        cache.set(key, result);

        if (cache.size > CACHE_LIMIT) {
            cache.delete(cache.keys().next().value as string);
        }
    }

    return result;
};

export const code: CodeHighlighterPlugin = {
    getSupportedLanguages: () => [...SUPPORTED],
    getThemes: () => ["github-light", "github-dark"],
    highlight,
    name: "shiki",
    supportsLanguage: (language) => resolveLanguage(language) !== undefined,
    type: "code-highlighter",
};
