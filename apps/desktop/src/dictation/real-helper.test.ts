/**
 * The real `whisper-cli` through the real `startRecognizer`, on the OS CI runs it on. Every other test here uses a stand-in helper
 * that prints to stdout whatever the arguments say, so only this one can show that the shipped binary hands its text back
 * (on Windows it used to print it to the console) and how fast the build is. It runs only when CI gives it a built helper.
 *
 * Environment: `NEORE_WHISPER_CLI` is the built `whisper-cli`; `NEORE_WHISPER_CLIP` a 16 kHz mono WAV of speech (whisper.cpp's own
 * `samples/jfk.wav`); `NEORE_WHISPER_EXPECT` a word the clip says ("country"); `NEORE_WHISPER_MODELS` comma-separated `name=path`
 * model files, of which the one named `small` is the default model of every supported platform; `NEORE_DICTATION_EXPECT` is
 * `supported` or `unsupported`, as for `catalog.test.ts`; `NEORE_WHISPER_TIMINGS` a file each run appends a table row to.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SAMPLE_RATE } from "./channels.js";
import { startRecognizer } from "./recognizer.js";

/**
 * "Too slow": the default model takes more than this many times the clip's own length on a four-core CI runner. The slowest build
 * S1 accepted (Linux arm64, small) took 0.84 times; the Windows arm64 build it rejected took 4.3. A supported platform must be inside
 * it; an unsupported one is only recorded, so the step summary says when it is safe to mark supported.
 *
 * `NEORE_WHISPER_RETRIES` re-runs a failed attempt. The windows-latest x64 leg sets it to 1: across 15 CI runs its factor was 0.43 to
 * 1.27 (median 0.62) except once, a single 39.7 s (3.61x) outlier that passed on re-run, i.e. a contended runner, not a slower build.
 * A retry keeps the 1.5x budget meaningful (the rejected Windows arm64 build took 4.3x every time); raising it past 3.6x would not.
 */
const BUDGET = 1.5;
const SPOKEN_WORDS = /neore|lunora|zoë/u;

const cli = process.env.NEORE_WHISPER_CLI;
const clip = process.env.NEORE_WHISPER_CLIP;
const models = (process.env.NEORE_WHISPER_MODELS ?? "")
    .split(",")
    .filter((entry) => entry.includes("="))
    .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const);

const pcmOf = (wav: Buffer): Buffer => wav.subarray(wav.indexOf("data") + 8);

describe.runIf(cli !== undefined && clip !== undefined && models.length > 0)("the real speech helper", () => {
    let directory: string;

    beforeAll(async () => {
        directory = await mkdtemp(path.join(os.tmpdir(), "neore-real-helper-"));
    });

    afterAll(async () => {
        await rm(directory, { force: true, recursive: true });
    });

    it.each(models)("recognises the clip with %s and hands the text back on stdout", { retry: Number(process.env.NEORE_WHISPER_RETRIES ?? 0), timeout: 300_000 }, async (name, modelPath) => {
        const pcm = pcmOf(readFileSync(clip as string));
        const clipSeconds = pcm.length / 2 / SAMPLE_RATE;
        const started = performance.now();
        const { text } = await startRecognizer({ cwd: directory, helper: { args: [], command: cli as string }, language: "en", modelPath }).transcribe(pcm);
        const seconds = (performance.now() - started) / 1000;
        const factor = seconds / clipSeconds;

        // Before anything is recorded: a run that returned no text in four seconds is not a measurement.
        expect(text.toLowerCase()).toContain(process.env.NEORE_WHISPER_EXPECT ?? "");
        // The helper's working folder is where it would leave a transcript if the output name ever opened a file.
        expect(await readdir(directory)).toStrictEqual([]);

        const inside = factor <= BUDGET;

        process.stdout.write(`real helper: ${os.platform()} ${os.arch()} ${name}: ${seconds.toFixed(1)} s for a ${clipSeconds.toFixed(1)} s clip (${factor.toFixed(2)}x, budget ${BUDGET}x)\n`);

        // A file of its own: the step summary is per step, and the workflow's last step needs to know a measurement was made.
        if (process.env.NEORE_WHISPER_TIMINGS !== undefined) {
            appendFileSync(
                process.env.NEORE_WHISPER_TIMINGS,
                `| ${os.platform()} ${os.arch()} | ${name} | ${seconds.toFixed(1)} s | ${clipSeconds.toFixed(1)} s | ${factor.toFixed(2)}x | ${inside ? "inside" : "outside"} |\n`,
            );
        }

        if (name === "small" && process.env.NEORE_DICTATION_EXPECT === "supported") {
            expect(factor, `the default model took ${factor.toFixed(2)} times the clip; this platform is too slow to be offered`).toBeLessThanOrEqual(BUDGET);
        }
    });

    it.each(models.slice(0, 1))("accepts the person's own words as its prompt through its argument file with %s, still recognises the clip, and leaves no file behind", { timeout: 300_000 }, async (_name, modelPath) => {
        const pcm = pcmOf(readFileSync(clip as string));
        const recognizer = startRecognizer({ cwd: directory, helper: { args: [], command: cli as string }, language: "en", modelPath, words: ["Neore", "Lunora", "Zoë"] });
        const { text } = await recognizer.transcribe(pcm);

        await recognizer.exited();
        expect(text.toLowerCase()).toContain(process.env.NEORE_WHISPER_EXPECT ?? "");
        expect(await readdir(directory)).toStrictEqual([]);
    });

    it.each(models.slice(0, 1))("does not put the person's words in the text of a silent clip with %s", { timeout: 300_000 }, async (_name, modelPath) => {
        const silence = Buffer.alloc(SAMPLE_RATE * 2);
        const { text } = await startRecognizer({ cwd: directory, helper: { args: [], command: cli as string }, language: "en", modelPath, words: ["Neore", "Lunora", "Zoë"] }).transcribe(silence);

        expect(text.toLowerCase()).not.toMatch(SPOKEN_WORDS);
    });
});
