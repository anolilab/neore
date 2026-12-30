/**
 * The second recogniser's helper (`packages/dictation-tinyasr`) and the app hold the same limits: a word, a language or a second of audio that
 * one side allows and the other refuses would lose what the person said. Each is read from the Rust source and compared.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { LOCKED_RECORDING_MS } from "./channels.js";
import { TIMEOUT_PER_AUDIO_MS, TRANSCRIBE_TIMEOUT_MS } from "./recognizer.js";
import { LANGUAGES } from "./settings.js";
import { MAX_WORD_LENGTH, MAX_WORDS } from "./words.js";

const HELPER = new URL("../../../../packages/dictation-tinyasr/", import.meta.url);

const rustConstant = (file: string, name: string): number => {
    const match = new RegExp(String.raw`const ${name}: (?:u64|usize) = ([\d_]+);`, "u").exec(readFileSync(new URL(`src/${file}`, HELPER), "utf8"));

    if (match?.[1] === undefined) {
        throw new Error(`no constant ${name} in ${file}`);
    }

    return Number(match[1].replaceAll("_", ""));
};

describe("the limits of the speech helper", () => {
    it("takes every list of words the settings store", () => {
        expect(rustConstant("request.rs", "MAX_WORDS")).toBe(MAX_WORDS);
        expect(rustConstant("request.rs", "MAX_WORD_CHARS")).toBe(MAX_WORD_LENGTH);
    });

    it("takes the longest recording", () => {
        expect(rustConstant("wav.rs", "MAX_SECONDS") * 1000).toBe(LOCKED_RECORDING_MS);
    });

    it("answers before the app stops waiting, however long the recording is", () => {
        // The app's time starts when it hands the audio over; the helper's when it has read it and its models.
        expect(rustConstant("program.rs", "MINUTE_LIMIT_SECONDS") * 1000).toBeLessThanOrEqual(TRANSCRIBE_TIMEOUT_MS - 20_000);
        expect(rustConstant("program.rs", "LIMIT_PER_SECOND")).toBe(TIMEOUT_PER_AUDIO_MS);
    });

    it("knows the languages the settings offer", () => {
        // `languages.rs` is held to this file by a test of its own.
        const { languages } = JSON.parse(readFileSync(new URL("upstream.json", HELPER), "utf8")) as { languages: Record<string, string> };

        expect(new Set(["auto", ...Object.keys(languages)])).toStrictEqual(new Set(LANGUAGES));
    });
});
