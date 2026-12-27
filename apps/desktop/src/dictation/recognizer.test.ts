import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseTranscript, RecognizerError, startRecognizer, sweepLeftoverFiles } from "./recognizer.js";

const FAKE = fileURLToPath(new URL("../../e2e/fixtures/fake-whisper-cli.mjs", import.meta.url));
const helper = { args: [FAKE], command: process.execPath };
const PROMPT_FILE_NAME = /^prompt-[0-9a-f]{32}\.args$/u;
const PROMPT_PREFIX = /^prompt-/u;
const pcm = (samples: number): Buffer => Buffer.alloc(samples * 2, 1);
/** Half of full scale: somebody is speaking. */
const loud = (samples: number): Buffer => Buffer.alloc(samples * 2, 0x40);

/**
 * What a helper killed from outside reports: a signal on POSIX. Windows has none for a process another one ended: libuv reports exit
 * code 1, and the helper is `failed`, not `crashed`. Either is an error to the user; the classification is the platform's.
 */
const ENDED = /^(?:crashed|failed)$/u;
const OUTPUT_FORMAT = /^-o(?:txt|vtt|srt|csv|json|jsn|lrc|wts|ml)$/u;
const KILLED = process.platform === "win32" ? "failed" : "crashed";

let directory: string;
let model: string;

beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "neore-recognizer-"));
    model = path.join(directory, "model.bin");
    await writeFile(model, "weights");
});

afterEach(async () => {
    await rm(directory, { force: true, maxRetries: 10, recursive: true, retryDelay: 100 });
});

describe("parseTranscript", () => {
    it("keeps one segment per line and joins them", () => {
        expect(parseTranscript(" Hello there.\n And more.\n")).toStrictEqual({ segments: ["Hello there.", "And more."], text: "Hello there. And more." });
    });

    it.each(["[BLANK_AUDIO]", "(music)", "[Music]", "*applause*", " [BLANK_AUDIO] \n\n"])("treats %j as silence", (output) => {
        expect(parseTranscript(output)).toStrictEqual({ segments: [], text: "" });
    });

    it("keeps speech that merely contains a parenthesis", () => {
        expect(parseTranscript("Call me (maybe) tomorrow.").text).toBe("Call me (maybe) tomorrow.");
    });

    it("drops the timestamp the helper prints before each segment", () => {
        expect(parseTranscript("\n[00:00:00.000 --> 00:00:03.500]   Hello there.\n[00:00:03.500 --> 00:00:05.000]   And more.\n")).toStrictEqual({
            segments: ["Hello there.", "And more."],
            text: "Hello there. And more.",
        });
        expect(parseTranscript("[00:00:00.000 --> 00:00:30.000]   [BLANK_AUDIO]\n").text).toBe("");
    });

    it("keeps multi-byte text intact", () => {
        expect(parseTranscript("こんにちは、世界。\n").text).toBe("こんにちは、世界。");
    });
});

describe("startRecognizer", () => {
    it("sends the audio to the helper as a 16 kHz mono WAV and returns its text", async () => {
        const recognizer = startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model });
        const result = await recognizer.transcribe(pcm(8000));

        expect(result.segments).toStrictEqual(["Hello from the fake recogniser, 8000 samples.", "Second segment."]);
        expect(result.text).toBe("Hello from the fake recogniser, 8000 samples. Second segment.");
    });

    it("reports silence as an empty transcript", async () => {
        await writeFile(model, "blank");

        const result = await startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model }).transcribe(pcm(8000));

        expect(result.text).toBe("");
    });

    it("passes the chosen language to the helper", async () => {
        const seen: string[] = [];
        const { spawn } = await import("node:child_process");

        await startRecognizer({
            cwd: directory,
            helper,
            language: "de",
            modelPath: model,
            spawn: (command, args, options) => {
                seen.push(...args);

                return spawn(command, args, options);
            },
        }).transcribe(pcm(100));

        expect(seen.slice(seen.indexOf("-l"))).toStrictEqual(["-l", "de"]);
    });

    it.each(["--model", "xx", "", "-h"])("refuses the language %j before anything is started", async (language) => {
        let started = false;

        expect(() =>
            startRecognizer({
                cwd: directory,
                helper,
                language: language as "auto",
                modelPath: model,
                spawn: () => {
                    started = true;

                    throw new Error("must not be started");
                },
            }),
        ).toThrow(RecognizerError);
        expect(started).toBe(false);
    });

    it("tells the helper to detect the language, to print its text itself and to write nothing to disk", async () => {
        const seen: string[] = [];
        const { spawn } = await import("node:child_process");

        await startRecognizer({
            cwd: directory,
            helper,
            language: "auto",
            modelPath: model,
            spawn: (command, args, options) => {
                seen.push(...args);

                return spawn(command, args, options);
            },
        }).transcribe(pcm(100));

        // `-otxt` would write to `/dev/stdout` (the console on Windows), which a pipe cannot be opened as: no text would come back.
        expect(seen.slice(seen.indexOf("-m"))).toStrictEqual(["-m", "model.bin", "-f", "-", "-of", "unused", "-np", "-l", "auto"]);
        // No output format at all: with a name that is not `-`, nothing is opened for writing.
        expect(seen.filter((argument) => OUTPUT_FORMAT.test(argument))).toStrictEqual([]);
    });

    it("rejects with `crashed`, not an unhandled error, when the helper is killed before the audio is written", async () => {
        const recognizer = startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model });
        const early = new Promise<string>((resolve) => {
            recognizer.onEarlyExit((error) => resolve(error.code));
        });

        process.kill(recognizer.pid as number, "SIGKILL");

        expect(await early).toBe(KILLED);
        await expect(recognizer.transcribe(pcm(8000))).rejects.toMatchObject({ code: KILLED });
    });

    it("reports that the helper has exited once it is killed, and at once when it already has", async () => {
        const recognizer = startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model });
        const exited = recognizer.exited();

        recognizer.kill();
        await exited;
        await expect(recognizer.exited()).resolves.toBeUndefined();
    });

    it("rejects with `crashed` when the helper dies while it holds the audio", async () => {
        await writeFile(model, "die");

        await expect(startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model }).transcribe(pcm(8000))).rejects.toMatchObject({ code: KILLED });
    });

    it("rejects with `failed` and keeps the engine's stderr for the log when the helper exits non-zero", async () => {
        await expect(startRecognizer({ cwd: directory, helper, language: "auto", modelPath: path.join(directory, "missing.bin") }).transcribe(pcm(8000))).rejects.toMatchObject({
            code: "failed",
            detail: expect.stringContaining("bad arguments"),
        });
    });

    it("rejects with `unavailable` when the helper is not installed", async () => {
        const recognizer = startRecognizer({ cwd: directory, helper: { args: [], command: path.join(directory, "no-such-helper") }, language: "auto", modelPath: model });
        const early = new Promise<string>((resolve) => {
            recognizer.onEarlyExit((error) => resolve(error.code));
        });

        expect(await early).toBe("unavailable");
        await expect(recognizer.transcribe(pcm(100))).rejects.toMatchObject({ code: "unavailable" });
    });

    it("kills a helper that does not answer in time", async () => {
        const script = path.join(directory, "hang.mjs");

        await writeFile(script, "setInterval(() => {}, 1000);\n");

        const recognizer = startRecognizer({ cwd: directory, helper: { args: [script], command: process.execPath }, language: "auto", modelPath: model, timeoutMs: 100 });

        await expect(recognizer.transcribe(pcm(100))).rejects.toMatchObject({ code: "timeout" });
    });

    it("gives the helper only the environment it needs", async () => {
        const script = path.join(directory, "env.mjs");

        await writeFile(script, "for await (const _ of process.stdin) {}\nprocess.stdout.write(Object.keys(process.env).join(' ') + '\\n');\n");
        process.env.NEORE_SECRET_FOR_TEST = "x";

        const result = await startRecognizer({ cwd: directory, helper: { args: [script], command: process.execPath }, language: "auto", modelPath: model }).transcribe(pcm(100));

        delete process.env.NEORE_SECRET_FOR_TEST;
        expect(result.text).toContain("PATH");
        expect(result.text).not.toContain("NEORE_SECRET_FOR_TEST");
    });

    it("kills the helper on request", async () => {
        const recognizer = startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model });

        recognizer.kill();
        // Ended by our own handle, Windows may or may not report a signal; both are an error.
        await expect(recognizer.transcribe(pcm(100))).rejects.toMatchObject({ code: process.platform === "win32" ? expect.stringMatching(ENDED) : "crashed" });
    });

    describe("the person's own words", () => {
        const spawned = async (options: { model?: string; words?: ReadonlyArray<string> }) => {
            const seen: string[] = [];
            const { spawn } = await import("node:child_process");
            const recognizer = startRecognizer({
                cwd: directory,
                helper,
                language: "de",
                modelPath: options.model ?? model,
                spawn: (command, args, spawnOptions) => {
                    seen.push(...args);

                    return spawn(command, args, spawnOptions);
                },
                words: options.words,
            });

            return { recognizer, seen };
        };

        it("passes nothing for an empty list: the helper gets the same arguments as before and no file is made", async () => {
            const { recognizer, seen } = await spawned({ words: [] });

            await recognizer.transcribe(pcm(100));
            expect(seen.slice(seen.indexOf("-m"))).toStrictEqual(["-m", "model.bin", "-f", "-", "-of", "unused", "-np", "-l", "de"]);
            expect(seen).not.toContain("--prompt");
            expect(await readdir(directory)).not.toContainEqual(expect.stringMatching(PROMPT_PREFIX));
        });

        it("primes the helper with the words, and keeps every one of them off its command line", async () => {
            const { recognizer, seen } = await spawned({ words: ["Neore", "Lunora Chat", "Zoë"] });
            const result = await recognizer.transcribe(pcm(100));

            expect(result.text).toContain("Prompt: Neore, Lunora Chat, Zoë");
            // The command line other accounts can read holds the script and one argument, the name of a file: no words, no model path.
            expect(seen).toHaveLength(2);
            expect(seen[1]?.slice(1)).toMatch(PROMPT_FILE_NAME);
        });

        it("writes the file for the owner alone and removes it once the helper has ended", async () => {
            const { recognizer, seen } = await spawned({ words: ["Neore"] });
            const name = seen.find((argument) => argument.startsWith("@"))?.slice(1) ?? "";

            expect(name).toMatch(PROMPT_FILE_NAME);

            if (process.platform !== "win32") {
                expect((await stat(path.join(directory, name))).mode % 0o1000).toBe(0o600);
            }

            await recognizer.transcribe(pcm(100));
            await recognizer.exited();
            expect(await readdir(directory)).not.toContain(name);
        });

        it("removes the argument file at once when a quit kills the helper", async () => {
            const { recognizer, seen } = await spawned({ words: ["Neore"] });
            const file = path.join(directory, seen.find((argument) => argument.startsWith("@"))?.slice(1) ?? "");

            expect(existsSync(file)).toBe(true);
            recognizer.kill({ removeNow: true });
            expect(existsSync(file)).toBe(false);
            await recognizer.exited();
        });

        it("removes the file when the helper is killed or cannot be started", async () => {
            const killed = await spawned({ words: ["Neore"] });

            killed.recognizer.kill();
            await killed.recognizer.exited();

            const missing = startRecognizer({ cwd: directory, helper: { args: [], command: path.join(directory, "no-such-helper") }, language: "auto", modelPath: model, words: ["Neore"] });

            await missing.exited();
            expect((await readdir(directory)).filter((name) => name.startsWith("prompt-"))).toStrictEqual([]);

            expect(() =>
                startRecognizer({
                    cwd: directory,
                    helper,
                    language: "auto",
                    modelPath: model,
                    spawn: () => {
                        throw new Error("no process");
                    },
                    words: ["Neore"],
                }),
            ).toThrow("no process");
            expect((await readdir(directory)).filter((name) => name.startsWith("prompt-"))).toStrictEqual([]);
        });

        it("tells the helper the model by its name inside its folder, and by its full path outside it", async () => {
            const { spawn } = await import("node:child_process");
            const files: string[][] = [];
            const spy = (modelPath: string) =>
                startRecognizer({
                    cwd: directory,
                    helper,
                    language: "auto",
                    modelPath,
                    spawn: (command, args, options) => {
                        const name = args.at(-1)?.slice(1) ?? "";

                        files.push(readFileSync(path.join(directory, name), "utf8").split("\n"));

                        return spawn(command, args, options);
                    },
                    words: ["Neore"],
                });

            await spy(model).transcribe(pcm(100));
            await writeFile(path.join(os.tmpdir(), "neore-outside-model.bin"), "weights");
            await spy(path.join(os.tmpdir(), "neore-outside-model.bin")).transcribe(pcm(100));
            await rm(path.join(os.tmpdir(), "neore-outside-model.bin"), { force: true });

            expect(files[0]?.slice(0, 2)).toStrictEqual(["-m", "model.bin"]);
            expect(files[1]?.slice(0, 2)).toStrictEqual(["-m", path.join(os.tmpdir(), "neore-outside-model.bin")]);
        });

        it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("still finishes when the argument file cannot be removed", async () => {
            const { spawn } = await import("node:child_process");
            const recognizer = startRecognizer({
                cwd: directory,
                helper,
                language: "auto",
                modelPath: model,
                spawn: (command, args, options) => {
                    chmodSync(directory, 0o500);

                    return spawn(command, args, options);
                },
                words: ["Neore"],
            });

            try {
                const { text } = await recognizer.transcribe(pcm(100));

                await recognizer.exited();
                expect(text).toContain("Hello");
            } finally {
                chmodSync(directory, 0o700);
            }

            // Left for the next start to sweep, which removes it.
            sweepLeftoverFiles(directory);
            expect((await readdir(directory)).filter((name) => name.startsWith("prompt-"))).toStrictEqual([]);
        });

        it("leaves out a segment that is only the person's words said back when the clip is silent, and keeps real speech around it", async () => {
            await writeFile(model, "echo");

            const echoed = await startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model, words: ["Neore", "Lunora Chat"] }).transcribe(pcm(100));

            expect(echoed).toStrictEqual({ segments: [], text: "" });
            await writeFile(model, "weights");

            const spoken = await startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model, words: ["Neore"] }).transcribe(pcm(100));

            expect(spoken.segments).toContain("Hello from the fake recogniser, 100 samples.");
        });

        it("keeps a segment that is only one of the words when somebody spoke it", async () => {
            await writeFile(model, "echo");

            const spoken = await startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model, words: ["Kubernetes"] }).transcribe(loud(8000));

            expect(spoken.segments).toStrictEqual(["Kubernetes"]);
        });

        it("cleans the words again before they reach the helper", async () => {
            const { recognizer } = await spawned({ words: ["a\nb", `${"x".repeat(500)}`, "a", "--prompt"] });
            const result = await recognizer.transcribe(pcm(100));

            expect(result.text).toContain("Prompt: a, b, --prompt");
        });

        it("refuses a model path that would split the argument file", async () => {
            expect(() => startRecognizer({ cwd: directory, helper, language: "auto", modelPath: `${model}\n-l\nxx`, words: ["Neore"] })).toThrow(RecognizerError);
            expect((await readdir(directory)).filter((name) => name.startsWith("prompt-"))).toStrictEqual([]);
        });

        it("does not keep the helper's own text for the log, since its usage text prints the prompt back", async () => {
            await writeFile(model, "usage");

            let failure: unknown;

            try {
                await startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model, words: ["Neore"] }).transcribe(pcm(100));
            } catch (error) {
                failure = error;
            }

            expect(failure).toBeInstanceOf(RecognizerError);
            expect((failure as RecognizerError).code).toBe("failed");
            expect((failure as RecognizerError).detail).not.toContain("Neore");
            expect((failure as RecognizerError).detail).toContain("exit 2");
        });

        it("still keeps the helper's text for the log when there are no words", async () => {
            await writeFile(model, "usage");

            await expect(startRecognizer({ cwd: directory, helper, language: "auto", modelPath: model }).transcribe(pcm(100))).rejects.toMatchObject({ detail: expect.stringContaining("usage: fake-whisper-cli") });
        });

        it("reports a folder it cannot write in as unavailable, and never starts the helper", async () => {
            let started = false;

            expect(() =>
                startRecognizer({
                    cwd: path.join(directory, "missing-folder"),
                    helper,
                    language: "auto",
                    modelPath: model,
                    spawn: () => {
                        started = true;

                        throw new Error("must not be started");
                    },
                    words: ["Neore"],
                }),
            ).toThrow(RecognizerError);
            expect(started).toBe(false);
        });

        it("sweeps argument files and an unfinished settings write that an earlier run left behind, and nothing else", async () => {
            const stale = `prompt-${"a".repeat(32)}.args`;

            await writeFile(path.join(directory, stale), "-m\n");
            await writeFile(path.join(directory, "prompt-notes.args"), "keep");
            await writeFile(path.join(directory, "settings.json"), "{}");
            await writeFile(path.join(directory, `settings.json.${randomUUID()}.tmp`), "{\"words\":[\"Neore\"]}");
            await writeFile(path.join(directory, "settings.json.notes.tmp"), "keep");
            sweepLeftoverFiles(directory);
            sweepLeftoverFiles(path.join(directory, "missing-folder"));
            expect((await readdir(directory)).filter((name) => name !== "model.bin").toSorted((a, b) => a.localeCompare(b))).toStrictEqual(["prompt-notes.args", "settings.json", "settings.json.notes.tmp"]);
        });
    });
});
