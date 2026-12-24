import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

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
    it("takes a line typed before the prompt when asked to keep it, which is what a stale answer to a forged question looks like", async () => {
        expect(await ask("y\n", { discardTyped: false }, "n\n")).toBe("y");
    });

    it("ignores everything typed before the question was shown, and counts what comes after", async () => {
        expect(await ask("y\ny\n", { discardTyped: true }, "n\n")).toBe("n");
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
