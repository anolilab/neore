import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSettingsStore, DEFAULT_SETTINGS, LANGUAGES, parseSettings, parseUpdate } from "./settings.js";
import { MAX_PROMPT_LENGTH, MAX_WORD_LENGTH, MAX_WORDS, normalizeWords, splitWords } from "./words.js";

const SEPARATORS_AND_CONTROLS = /[\p{Cc}\u{2028}\u{2029}]/u;
const KNOWN = new Set(["large-v3-turbo-q5_0", "small"]);

describe("parseSettings", () => {
    it("is off, automatic and on the machine's default model when there is nothing stored", () => {
        expect(parseSettings(undefined, KNOWN)).toStrictEqual({ enabled: false, language: "auto", model: undefined, words: [] });
        expect(DEFAULT_SETTINGS.enabled).toBe(false);
    });

    it.each([[undefined], [null], ["a, b"], [7], [{}], [["ok", 3]]])("reads words that are %j on their own, never touching the other fields", (words) => {
        const parsed = parseSettings(JSON.stringify({ enabled: true, language: "de", model: "small", words }), KNOWN);

        expect(parsed).toMatchObject({ enabled: true, language: "de", model: "small" });
        expect(parsed.words).toStrictEqual(Array.isArray(words) ? ["ok"] : []);
    });

    it("keeps stored words, cleaned, and never turns dictation on because of them", () => {
        const parsed = parseSettings(JSON.stringify({ words: ["Neore", "Neore", " ", `${"x".repeat(MAX_WORD_LENGTH + 1)}`] }), KNOWN);

        expect(parsed).toStrictEqual({ enabled: false, language: "auto", model: undefined, words: ["Neore"] });
    });

    it.each(["", "not json", "null", "[]", "42", "\"true\""])("falls back to the defaults for %j", (raw) => {
        expect(parseSettings(raw, KNOWN)).toStrictEqual(DEFAULT_SETTINGS);
    });

    it.each([["true"], ["1"], ["\"yes\""], ["{}"], ["null"]])("keeps the switch off unless it is exactly true: enabled = %s", (value) => {
        expect(parseSettings(`{"enabled":${value}}`, KNOWN).enabled).toBe(value === "true");
    });

    it("keeps a valid choice and drops each invalid field on its own", () => {
        expect(parseSettings("{\"enabled\":true,\"language\":\"de\",\"model\":\"small\"}", KNOWN)).toStrictEqual({ enabled: true, language: "de", model: "small", words: [] });
        expect(parseSettings("{\"enabled\":true,\"language\":\"--evil\",\"model\":\"../x\"}", KNOWN)).toStrictEqual({ enabled: true, language: "auto", model: undefined, words: [] });
    });
});

describe("normalizeWords", () => {
    it("keeps a list of words as it is", () => {
        expect(normalizeWords(["Neore", "Lunora", "Zoë"])).toStrictEqual(["Neore", "Lunora", "Zoë"]);
    });

    it("splits on commas and line breaks, trims, collapses spaces and drops empty entries and repeats", () => {
        expect(normalizeWords(["a, b\nc\r\nd", "  e   f  ", "", " , ", "a"])).toStrictEqual(["a", "b", "c", "d", "e f"]);
    });

    it("turns control characters and separators into spaces so a word cannot carry a line break or a NUL", () => {
        const words = normalizeWords(["x\u{0}y", "tab\tbed", "bell\u{7}", "line\u{2028}sep"]);

        expect(words).toStrictEqual(["x y", "tab bed", "bell", "line", "sep"]);
        expect(words.join("")).not.toMatch(SEPARATORS_AND_CONTROLS);
    });

    it.each([undefined, null, "word", 42, {}, [[]], [1, null, {}]])("gives an empty list for %j", (input) => {
        expect(normalizeWords(input)).toStrictEqual([]);
    });

    it("skips what is not a string and keeps the strings around it", () => {
        expect(normalizeWords(["a", 1, null, "b"])).toStrictEqual(["a", "b"]);
    });

    it("drops a word over the length limit and keeps one that is exactly at it", () => {
        const long = "x".repeat(MAX_WORD_LENGTH + 1);
        const exact = "y".repeat(MAX_WORD_LENGTH);

        expect(normalizeWords([long, exact])).toStrictEqual([exact]);
    });

    it("counts a word's length in characters, not in code units", () => {
        const emoji = "😀".repeat(MAX_WORD_LENGTH);

        expect(normalizeWords([emoji])).toStrictEqual([emoji]);
        expect(normalizeWords([`${emoji}😀`])).toStrictEqual([]);
    });

    it("cuts the list at the word limit", () => {
        const many = Array.from({ length: MAX_WORDS + 20 }, (_, index) => `w${index}`);

        expect(normalizeWords(many)).toHaveLength(MAX_WORDS);
        expect(normalizeWords(many)[0]).toBe("w0");
    });

    it("cuts the list where the prompt they make would pass its total length", () => {
        const words = normalizeWords(Array.from({ length: MAX_WORDS }, (_, index) => `${String(index).padStart(2, "0")}${"z".repeat(MAX_WORD_LENGTH - 2)}`));

        expect(words.join(", ").length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
        expect(words.length).toBeLessThan(MAX_WORDS);
        expect(words.length).toBeGreaterThan(0);
    });

    it("counts the total in characters like the word length, not in UTF-16 units", () => {
        const emoji = "😀".repeat(MAX_WORD_LENGTH);
        const words = normalizeWords(Array.from({ length: 12 }, (_, index) => `${String(index).padStart(2, "0")}${emoji.slice(0, -2 * 2)}`));

        expect([...words.join(", ")].length).toBeLessThanOrEqual(MAX_PROMPT_LENGTH);
        expect(words.length).toBeGreaterThan(5);
    });
});

describe("splitWords", () => {
    it("is the words before any limit, so a window can tell what a limit cut", () => {
        const long = "x".repeat(MAX_WORD_LENGTH + 1);

        expect(splitWords(["a,  b\nc  d", long, "a"])).toStrictEqual(["a", "b", "c d", long]);
        expect(normalizeWords(["a,  b\nc  d", long, "a"])).toStrictEqual(["a", "b", "c d"]);
    });
});

describe("parseUpdate", () => {
    it("accepts the four fields", () => {
        expect(parseUpdate({ enabled: true, language: "zh", model: "small", words: ["Neore"] }, KNOWN)).toStrictEqual({ enabled: true, language: "zh", model: "small", words: ["Neore"] });
    });

    it("cleans the words it takes", () => {
        expect(parseUpdate({ words: ["a, b", "a", "\u{0}"] }, KNOWN)).toStrictEqual({ words: ["a", "b"] });
    });

    it.each([["a string", "a, b"], ["a number", 1], ["a list with a number", ["a", 1]], ["null", null]])("refuses words that are %s", (_name, words) => {
        expect(() => parseUpdate({ words }, KNOWN)).toThrow(TypeError);
    });

    it.each([
        ["not an object", "on"],
        ["an array", [true]],
        ["null", null],
        ["a string switch", { enabled: "true" }],
        ["an unknown language", { language: "xx" }],
        ["a language that is a flag", { language: "-h" }],
        ["an unknown model", { model: "huge" }],
        ["an unknown key", { enabled: true, extra: 1 }],
    ])("refuses %s", (_name, payload) => {
        expect(() => parseUpdate(payload, KNOWN)).toThrow(TypeError);
    });

    it("offers the nine benchmark languages and detection", () => {
        expect(new Set(LANGUAGES)).toStrictEqual(new Set(["auto", "de", "en", "es", "fr", "it", "ja", "pl", "pt", "zh"]));
    });
});

describe("the settings file", () => {
    let directory: string;
    let file: string;

    beforeEach(async () => {
        directory = await mkdtemp(path.join(os.tmpdir(), "neore-dictation-settings-"));
        file = path.join(directory, "dictation", "settings.json");
    });

    afterEach(async () => {
        await rm(directory, { force: true, recursive: true });
    });

    it("starts off when the file is missing and writes nothing until something changes", async () => {
        const store = createSettingsStore(file, KNOWN);

        expect(store.get()).toStrictEqual(DEFAULT_SETTINGS);
        await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("stores a change and reads it back in a new store, leaving no temp file", async () => {
        createSettingsStore(file, KNOWN).update({ enabled: true, language: "it" });

        expect(createSettingsStore(file, KNOWN).get()).toStrictEqual({ enabled: true, language: "it", model: undefined, words: [] });
        expect(await readdir(path.dirname(file))).toStrictEqual(["settings.json"]);
    });

    it("stores the words, keeps them through another change, and cleans a list that was not cleaned", async () => {
        const store = createSettingsStore(file, KNOWN);

        store.update({ words: ["Neore", "Lunora"] });
        store.update({ language: "de" });
        expect(createSettingsStore(file, KNOWN).get().words).toStrictEqual(["Neore", "Lunora"]);
        expect(store.update({ words: ["a\nb", "a"] }).words).toStrictEqual(["a", "b"]);
    });

    it("reads a file somebody edited into nonsense as the defaults", async () => {
        await createSettingsStore(file, KNOWN).update({ enabled: true });
        await writeFile(file, "{\"enabled\":\"on\"");

        expect(createSettingsStore(file, KNOWN).get().enabled).toBe(false);
    });
});
