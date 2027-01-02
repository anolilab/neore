/**
 * One line of input from a terminal or a pipe. Split from `bin.ts` so it can be driven with streams in tests.
 */
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { Writable } from "node:stream";

export interface ReadLineOptions {
    /**
     * Throw away what was typed or piped before the prompt is shown, and count only a line that arrives after it was
     * written: for a question whose answer must be given to that question and no other (a permission request).
     */
    discardTyped?: boolean;
    /** Typed characters are not echoed (the prompt still is). */
    secret?: boolean;
    /** Ends the read with `null` and moves the cursor off the prompt line. */
    signal?: AbortSignal;
}

type Input = Readable & { isTTY?: boolean };

/** Calls back once the stream has delivered what is already buffered: a read happens in the poll phase, so one loop turn is enough. */
const whenSettled = (then: () => void): void => {
    setImmediate(() => {
        setImmediate(then);
    });
};

const settle = async (): Promise<void> => {
    await new Promise<void>(whenSettled);
};

/** A line without the NULs in it: on a dumb terminal readline takes a key it does not know for a letter. */
const withoutNuls = (line: string): string => line.replaceAll("\0", "");

/**
 * Linux hands on a Ctrl-D that was typed before the terminal is read key by key as a NUL, which readline does not know. Only what was typed
 * before counts: later a NUL is a Ctrl-Space. Returns what stops the listening, for a prompt that closes sooner.
 */
const onEarlyEnd = (input: Input, isEmpty: () => boolean, end: () => void): (() => void) => {
    const onKey = (_text: string | undefined, key: { sequence?: string }): void => {
        if (key.sequence === "\0" && isEmpty()) {
            end();
        }
    };

    const stop = (): void => {
        input.off("keypress", onKey);
    };

    input.on("keypress", onKey);
    whenSettled(stop);

    return stop;
};

export const readLineFrom = async (
    input: Input,
    stderr: { write: (text: string) => unknown },
    prompt: string,
    options: ReadLineOptions = {},
): Promise<string | null> => {
    if (options.signal?.aborted) {
        return null;
    }

    let isVisible = !options.discardTyped;
    const output = new Writable({
        write(chunk: Buffer | string, _encoding, callback) {
            if (isVisible && !options.secret) {
                stderr.write(chunk.toString());
            }

            callback();
        },
    });
    const isTerminal = input.isTTY === true;
    const rl = createInterface({ input, output, terminal: isTerminal });

    if (options.discardTyped) {
        // Nothing typed yet counts: lines that arrive while the stream settles have no listener, and a half-typed line is cleared.
        await settle();

        // Withdrawn while it settled: there is no question to show.
        if (options.signal?.aborted) {
            rl.close();

            return null;
        }

        if (isTerminal) {
            rl.write(null, { ctrl: true, name: "u" });
        }

        isVisible = true;
    }

    stderr.write(prompt);

    return await new Promise<string | null>((resolve) => {
        let isAnswered = false;

        options.signal?.addEventListener(
            "abort",
            () => {
                stderr.write("\n");
                rl.close();
            },
            { once: true },
        );
        rl.once("line", (line) => {
            isAnswered = true;
            rl.close();

            if (options.secret) {
                stderr.write("\n");
            }

            resolve(withoutNuls(line));
        });
        // Ctrl-C at a prompt ends input (the REPL exits) instead of pausing readline.
        rl.once("SIGINT", () => {
            stderr.write("\n");
            rl.close();
        });
        rl.once("close", () => {
            if (!isAnswered) {
                resolve(null);
            }
        });

        if (isTerminal && !options.discardTyped) {
            const stopListening = onEarlyEnd(
                input,
                () => withoutNuls(rl.line) === "",
                () => {
                    stderr.write("\n");
                    rl.close();
                },
            );

            rl.once("close", stopListening);
        }
    });
};
