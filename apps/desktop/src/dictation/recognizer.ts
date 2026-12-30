import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { SAMPLE_RATE } from "./channels.js";
import type { Language } from "./settings.js";
import { isLanguage } from "./settings.js";
import { wavBytes } from "./wav.js";
import { normalizeWords, WORD_JOINER } from "./words.js";

/** Waiting for the text of up to a minute of audio: model load is mostly done by then, so this covers only the decode. */
export const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** What each millisecond of audio past the first minute adds: the large model on a computer without a GPU takes several times the length of the audio. */
export const TIMEOUT_PER_AUDIO_MS = 4;
/** The waiting time is counted in steps of this, so the hours a computer slept through count as one step. */
const TIMEOUT_STEP_MS = 1000;
/** Ten minutes of speech are about 15 KB of text. */
const MAX_STDOUT_BYTES = 1_048_576;
const STDERR_TAIL_BYTES = 2000;
/** Variables the helper needs and nothing else: it gets no credentials and no proxy settings from our environment. */
const ENV_ALLOWLIST = ["HOME", "PATH", "SystemRoot", "TEMP", "TMP", "TMPDIR", "USERPROFILE"];

export type RecognizerFailure = "crashed" | "failed" | "timeout" | "unavailable";

export class RecognizerError extends Error {
    public readonly code: RecognizerFailure;

    /** The end of the helper's stderr, for the log. It carries engine messages, not audio or text. */
    public readonly detail: string;

    public constructor(code: RecognizerFailure, message: string, detail = "") {
        super(message);
        this.name = "RecognizerError";
        this.code = code;
        this.detail = detail;
    }
}

export interface HelperCommand {
    /** Fixed arguments that come before the recogniser's own (a script path, when the helper is a script). */
    args: ReadonlyArray<string>;
    command: string;
}

export interface Transcript {
    segments: string[];
    text: string;
}

export interface Recognizer {
    /** Resolves once the helper process has ended (killed, crashed or done), so its model file is no longer open. */
    exited: () => Promise<void>;
    /** Stops the helper. Safe to call after it has exited. `removeNow` also removes its argument file at once, for a quit that will not wait. */
    kill: (options?: { removeNow?: boolean }) => void;
    /** Called once if the helper exits or fails to start before `transcribe` was called. */
    onEarlyExit: (listener: (error: RecognizerError) => void) => void;
    pid: number | undefined;
    /** Writes the audio to the helper's stdin as a WAV, and resolves with its text once it exits cleanly. Call once. */
    transcribe: (pcm: Buffer) => Promise<Transcript>;
}

export interface RecognizerOptions {
    /** Where the helper runs: a folder we control, so any file it might write lands there. */
    cwd: string;
    helper: HelperCommand;
    /** What the user is dictating in; `auto` lets the model detect it. Checked here too, since it ends up in the helper's arguments. */
    language: Language;
    modelPath: string;
    spawn?: (command: string, args: ReadonlyArray<string>, options: SpawnOptions) => ChildProcess;
    timeoutMs?: number;

    /**
     * The person's own words, which the helper is primed with (its initial prompt). They never reach its command line, which other accounts
     * on the computer can read: they go in a response file in `cwd`, which must be a private folder, removed when the helper has ended.
     * Cleaned again here (`normalizeWords`), since the text ends up in the helper's input.
     */
    words?: ReadonlyArray<string>;
}

const REMOVE_RETRIES = 3;
const REMOVE_RETRY_MS = 100;
const LINE_BREAK_ANYWHERE = /[\n\r]/u;
/** A response file the helper reads its arguments from (`@name`): one argument per line. Its name is random; `sweepLeftoverFiles` removes leftovers. */
const PROMPT_FILE = /^prompt-[0-9a-f]{32}\.args$/u;
/** The temporary file a settings write goes through (`atomic-file.ts`); a crash between its write and its rename leaves it, with the words in it. */
const SETTINGS_TEMPORARY_FILE = /^settings\.json\.[0-9a-f-]{36}\.tmp$/u;

/**
 * Removes a file and never throws. Where Windows holds it for a moment (a scanner) it tries again a few times, a little later and without
 * waiting here (`rmSync`'s own retries need `recursive`, which could remove a folder of that name); one still held is swept at the next start.
 */
const removeQuietly = (file: string, retries = REMOVE_RETRIES): void => {
    try {
        rmSync(file, { force: true });
    } catch {
        if (retries > 0) {
            setTimeout(removeQuietly, REMOVE_RETRY_MS, file, retries - 1).unref();
        }
    }
};

/** Removes what an earlier run left behind (it was killed or crashed): argument files of a helper, and a settings write that did not finish. */
export const sweepLeftoverFiles = (directory: string): void => {
    try {
        for (const name of readdirSync(directory)) {
            if (PROMPT_FILE.test(name) || SETTINGS_TEMPORARY_FILE.test(name)) {
                removeQuietly(path.join(directory, name));
            }
        }
    } catch {
        // No folder yet, or not readable: there is nothing of ours to remove.
    }
};

/** The timestamps the helper prints before each segment. */
const TIMESTAMP = /^\[\d+:\d{2}:\d{2}\.\d{3} --> \d+:\d{2}:\d{2}\.\d{3}\]\s*/u;
const LINE_BREAK = /\r?\n/u;
/** A segment that is only an annotation (`[BLANK_AUDIO]`, `(music)`, `*applause*`): the model's note about silence, not speech. */
const ANNOTATION = /^(?:\[[^\]]*\]|\([^)]*\)|\*[^*]*\*)$/u;

/**
 * How the helper is told to put its text on stdout. With `-f -` it has no file name to derive an output from, and upstream's stdin
 * mode (`-otxt`) opens `/dev/stdout` (the console, `CON`, on Windows). Neither is our pipe: a pipe is a socket here, which cannot be
 * opened by path, so the helper exits cleanly with no text. An output name that is not `-` makes it print each segment to
 * stdout itself, one line per segment behind a timestamp (`parseTranscript` strips it), and with no `-o*` format flag no file is
 * opened under that name. The CI run of the real helper on every OS is what shows this.
 */
const OUTPUT_ARGUMENTS = ["-of", "unused"];

/** One segment per line of the recogniser's output, timestamps removed; empty lines and annotations are dropped. */
export const parseTranscript = (output: string): Transcript => {
    const segments = output
        .split(LINE_BREAK)
        .map((line) => line.replace(TIMESTAMP, "").trim())
        .filter((line) => line !== "" && !ANNOTATION.test(line));

    return { segments, text: segments.join(" ") };
};

/**
 * The model's path relative to `cwd` when it lies inside it, else as it is. The helper checks that the model exists with the Windows
 * code page, before it reads the path as UTF-8, so an absolute path under a profile folder with non-ASCII letters is "not found"; the
 * model's own name is ASCII and the folder it runs in is `cwd`.
 */
const relativeModelPath = (cwd: string, modelPath: string): string => {
    const relative = path.relative(cwd, modelPath);

    return relative === "" || relative.startsWith("..") || path.isAbsolute(relative) ? modelPath : relative;
};

/**
 * Writes the arguments to a new owner-only file in `cwd` and returns its name (relative to `cwd`, which the helper runs in: a path with
 * non-ASCII letters in a profile folder would not open on Windows). The helper reads a lone `@file` argument as its argument list, one
 * per line, so a line break in any of them would split it: the words have none, and a model path with one is refused.
 */
const writePromptFile = (cwd: string, lines: ReadonlyArray<string>): { name: string; remove: (retry?: boolean) => void } => {
    if (lines.some((line) => LINE_BREAK_ANYWHERE.test(line))) {
        throw new RecognizerError("unavailable", "The speech engine could not be started");
    }

    const name = `prompt-${randomBytes(16).toString("hex")}.args`;
    const file = path.join(cwd, name);

    try {
        writeFileSync(file, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
    } catch (error) {
        removeQuietly(file);

        throw new RecognizerError("unavailable", "The speech engine could not be started", String((error as NodeJS.ErrnoException).code ?? "write failed"));
    }

    return { name, remove: (retry = true) => removeQuietly(file, retry ? REMOVE_RETRIES : 0) };
};

const NOT_LETTERS = /[^\p{L}\p{N}]+/gu;
const spelled = (text: string): string => text.toLowerCase().replaceAll(NOT_LETTERS, " ").trim();

/** Below this level (a hundredth of full scale, about -40 dB) a clip is room noise: nobody spoke. */
const SILENCE_RMS = 0.01 * 32_768;

/** The level is taken over stretches of this many samples (10 s): over a long clip, its pauses would hide a few spoken words. */
const LEVEL_SAMPLES = SAMPLE_RATE * 10;

const isNearSilent = (pcm: Buffer): boolean => {
    const samples = Math.floor(pcm.length / 2);

    for (let start = 0; start < samples; start += LEVEL_SAMPLES) {
        const end = Math.min(start + LEVEL_SAMPLES, samples);
        let energy = 0;

        for (let index = start; index < end; index += 1) {
            energy += pcm.readInt16LE(index * 2) ** 2;
        }

        if (Math.sqrt(energy / (end - start)) >= SILENCE_RMS) {
            return false;
        }
    }

    return true;
};

const timeoutFor = (pcm: Buffer): number => {
    const audioMs = pcm.length / 2 / (SAMPLE_RATE / 1000);

    return TRANSCRIBE_TIMEOUT_MS + Math.max(0, audioMs - 60_000) * TIMEOUT_PER_AUDIO_MS;
};

/**
 * On a silent clip the engine can say its own prompt back; a segment that is the person's words and nothing else is dropped then. When
 * somebody did speak, such a segment is what they said ("Kubernetes." for a prompt of "Kubernetes"), so it stays.
 */
const withoutPrompt = (transcript: Transcript, prompt: string): Transcript => {
    const echo = spelled(prompt);
    const segments = transcript.segments.filter((segment) => spelled(segment) !== echo);

    return segments.length === transcript.segments.length ? transcript : { segments, text: segments.join(" ") };
};

const helperEnvironment = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {};

    for (const name of ENV_ALLOWLIST) {
        if (process.env[name] !== undefined) {
            env[name] = process.env[name];
        }
    }

    return env;
};

/**
 * Starts the helper at once, so it loads the model while the user is still speaking, and then reads the audio
 * from its stdin: the audio never touches a file. Whatever the helper does (crash, hang, garbage), the app only sees a
 * `RecognizerError`.
 */
export const startRecognizer = (options: RecognizerOptions): Recognizer => {
    if (!isLanguage(options.language)) {
        throw new RecognizerError("unavailable", "The dictation language is not supported");
    }

    const spawn = options.spawn ?? nodeSpawn;
    // `-l`: the default is English, which would turn other languages into English, so it is always given (`auto` detects).
    const helperArguments = ["-m", relativeModelPath(options.cwd, options.modelPath), "-f", "-", ...OUTPUT_ARGUMENTS, "-np", "-l", options.language];
    const words = normalizeWords(options.words);
    const prompt = words.length === 0 ? undefined : words.join(WORD_JOINER);
    // Nothing is passed for an empty list.
    const promptFile = prompt === undefined ? undefined : writePromptFile(options.cwd, [...helperArguments, "--prompt", prompt]);
    const args = [...options.helper.args, ...promptFile === undefined ? helperArguments : [`@${promptFile.name}`]];
    let child: ChildProcess;

    try {
        child = spawn(options.helper.command, args, {
            cwd: options.cwd,
            env: helperEnvironment(),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
    } catch (error) {
        promptFile?.remove();

        throw error;
    }

    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = "";
    let outputTooLarge = false;
    let transcribing = false;
    let ended = undefined as RecognizerError | "clean" | undefined;
    const earlyExitListeners: ((error: RecognizerError) => void)[] = [];
    const endedListeners: (() => void)[] = [];

    /** Read through a function: TypeScript would otherwise narrow `ended` for good after the first check. */
    const failure = (): RecognizerError | undefined => ended instanceof RecognizerError ? ended : undefined;

    const end = (outcome: RecognizerError | "clean"): void => {
        if (ended !== undefined) {
            return;
        }

        ended = outcome;

        try {
            if (outcome !== "clean" && !transcribing) {
                for (const listener of earlyExitListeners) {
                    listener(outcome);
                }
            }

            for (const listener of endedListeners) {
                listener();
            }
        } finally {
            promptFile?.remove();
        }
    };

    // A killed helper makes the write to its stdin fail with EPIPE; unhandled, that would take the app down with it.
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;

        if (stdoutBytes > MAX_STDOUT_BYTES) {
            outputTooLarge = true;
            child.kill();

            return;
        }

        stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
        // With the person's words in use the helper's own text is not kept: it can print them back (its usage text shows the prompt).
        if (promptFile !== undefined) {
            return;
        }

        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
        end(
            new RecognizerError(
                "unavailable",
                error.code === "ENOENT" ? "The speech engine is not installed" : "The speech engine could not be started",
                String(error),
            ),
        );
    });
    child.once("close", (code, signal) => {
        if (outputTooLarge) {
            end(new RecognizerError("failed", "The speech engine returned too much text", stderrTail));
        } else if (signal !== null) {
            end(new RecognizerError("crashed", "The speech engine stopped unexpectedly", `${signal}\n${stderrTail}`));
        } else if (code === 0) {
            end("clean");
        } else {
            end(new RecognizerError("failed", "The speech engine could not read the audio", `exit ${code}\n${stderrTail}`));
        }
    });

    const kill = (killOptions?: { removeNow?: boolean }): void => {
        if (ended === undefined) {
            child.kill();
        }

        if (killOptions?.removeNow === true) {
            promptFile?.remove(false);
        }
    };

    const transcribe = async (pcm: Buffer): Promise<Transcript> => {
        transcribing = true;

        const earlier = failure();

        if (earlier !== undefined) {
            throw earlier;
        }

        let left = options.timeoutMs ?? timeoutFor(pcm);
        let timer: ReturnType<typeof setInterval> | undefined;
        const finished = new Promise<void>((resolve) => {
            endedListeners.push(resolve);

            if (ended !== undefined) {
                resolve();
            }
        });
        const timedOut = new Promise<"timeout">((resolve) => {
            const step = Math.min(TIMEOUT_STEP_MS, left);

            timer = setInterval(() => {
                left -= step;

                if (left <= 0) {
                    resolve("timeout");
                }
            }, step);
        });

        child.stdin?.end(wavBytes(pcm, SAMPLE_RATE));

        try {
            if (await Promise.race([finished, timedOut]) === "timeout") {
                child.kill();

                throw new RecognizerError("timeout", "The speech engine took too long", stderrTail);
            }
        } finally {
            clearInterval(timer);
        }

        const later = failure();

        if (later !== undefined) {
            throw later;
        }

        const transcript = parseTranscript(Buffer.concat(stdout).toString("utf8"));

        return prompt !== undefined && isNearSilent(pcm) ? withoutPrompt(transcript, prompt) : transcript;
    };

    return {
        exited: async () => {
            await new Promise<void>((resolve) => {
                if (ended === undefined) {
                    endedListeners.push(resolve);
                } else {
                    resolve();
                }
            });
        },
        kill,
        onEarlyExit: (listener) => {
            const earlier = failure();

            if (earlier !== undefined && !transcribing) {
                listener(earlier);

                return;
            }

            earlyExitListeners.push(listener);
        },
        pid: child.pid,
        transcribe,
    };
};
