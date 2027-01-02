import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readLineFrom } from "./read-line";

/** A stderr that says when the prompt has been written, and keeps everything written. */
const screen = (prompt: string) => {
    const chunks: string[] = [];
    const { promise: prompted, resolve: shown } = Promise.withResolvers<void>();

    return {
        prompted,
        text: () => chunks.join(""),
        write: (chunk: string) => {
            chunks.push(chunk);

            if (chunk === prompt) {
                shown();
            }
        },
    };
};

const ask = async (typedBefore: string, options: { discardTyped: boolean }, answer: string) => {
    const input = new PassThrough();
    const stderr = screen("Allow once? ");

    input.write(typedBefore);

    const line = readLineFrom(input, stderr, "Allow once? ", options);

    await stderr.prompted;
    input.write(answer);

    return await line;
};

describe("readLineFrom", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("takes a line typed before the prompt when asked to keep it, which is what a stale answer to a forged question looks like", async () => {
        expect(await ask("y\n", { discardTyped: false }, "n\n")).toBe("y");
    });

    it("ignores everything typed before the question was shown, and counts what comes after", async () => {
        expect(await ask("y\ny\n", { discardTyped: true }, "n\n")).toBe("n");
    });

    // What Linux makes of a Ctrl-D typed while nothing reads the terminal key by key: between two prompts, say.
    // Readline reads a dumb terminal by rules of its own.
    it.each(["xterm-256color", "dumb"])("ends at a Ctrl-D typed before the prompt, with nothing on the line (%s)", async (terminal) => {
        vi.stubEnv("TERM", terminal);

        const input = Object.assign(new PassThrough(), { isTTY: true });

        input.write("\0");
        expect(await readLineFrom(input, screen("> "), "> ")).toBeNull();
    });

    it.each(["xterm-256color", "dumb"])("keeps what was typed before the prompt, also when a Ctrl-D came after it (%s)", async (terminal) => {
        vi.stubEnv("TERM", terminal);

        const input = Object.assign(new PassThrough(), { isTTY: true });
        const stderr = screen("> ");

        input.write("he\0");

        const line = readLineFrom(input, stderr, "> ");

        await stderr.prompted;
        input.write("llo\r");
        expect(await line).toBe("hello");
    });

    it("leaves the next prompt to itself when it was answered at once", async () => {
        const input = Object.assign(new PassThrough(), { isTTY: true });
        const stderr = screen("> ");

        input.write("\r");
        expect(await readLineFrom(input, stderr, "> ")).toBe("");

        const next = readLineFrom(input, stderr, "> ");

        input.write("\0");
        expect(await next).toBeNull();
        // One line break for the prompt that ended, none of the one before it.
        expect(stderr.text().endsWith("> \n")).toBe(true);
    });

    it("takes no Ctrl-Space at the prompt for an end", async () => {
        const input = Object.assign(new PassThrough(), { isTTY: true });
        const line = readLineFrom(input, screen("> "), "> ");

        // Past the turns of the event loop in which what was typed before still comes.
        for (let turn = 0; turn < 5; turn += 1) {
            await setImmediate();
        }

        input.write("\0");
        input.write("hello\r");
        expect(await line).toBe("hello");
    });

    it("clears a line that was typed but not finished before the question", async () => {
        const input = Object.assign(new PassThrough(), { isTTY: true });
        const stderr = screen("Allow once? ");

        input.write("yes");

        const line = readLineFrom(input, stderr, "Allow once? ", { discardTyped: true });

        await stderr.prompted;
        input.write("n\n");
        expect(await line).toBe("n");
    });

    it("shows nothing when the question is withdrawn before it was shown", async () => {
        const stderr = screen("never shown");
        const controller = new AbortController();
        const line = readLineFrom(new PassThrough(), stderr, "never shown", { discardTyped: true, signal: controller.signal });

        controller.abort("done");
        expect(await line).toBeNull();
        expect(stderr.text()).toBe("");
    });

    it("ends with null and leaves the prompt line when the question is withdrawn", async () => {
        const input = new PassThrough();
        const stderr = screen("Allow once? ");
        const controller = new AbortController();
        const line = readLineFrom(input, stderr, "Allow once? ", { discardTyped: true, signal: controller.signal });

        await stderr.prompted;
        controller.abort("done");
        expect(await line).toBeNull();
        expect(stderr.text()).toBe("Allow once? \n");
        expect(await readLineFrom(input, stderr, "again? ", { signal: controller.signal })).toBeNull();
    });
});
