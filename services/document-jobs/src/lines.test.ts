import { describe, expect, it } from "vitest";

import { LineTooLongError, readLines } from "./lines";

const streamOf = (chunks: string[]): ReadableStream<Uint8Array> => {
    const encoder = new TextEncoder();

    return new ReadableStream({
        start: (controller) => {
            for (const chunk of chunks) {
                controller.enqueue(encoder.encode(chunk));
            }

            controller.close();
        },
    });
};

const collect = async (body: ReadableStream<Uint8Array>, max = 1000): Promise<string[]> => {
    const lines: string[] = [];

    const decoder = new TextDecoder();

    for await (const line of readLines(body, max)) {
        lines.push(decoder.decode(line));
    }

    return lines;
};

describe(readLines, () => {
    it("joins a line split across chunks, and skips blank lines", async () => {
        expect(await collect(streamOf(['{"a":', "1}\n\n", '{"b":2}\n{"c"', ":3}\n"]))).toStrictEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    });

    it("drops a last line that has no newline: the server went away mid-event", async () => {
        expect(await collect(streamOf(['{"a":1}\n{"b":']))).toStrictEqual(['{"a":1}']);
    });

    it("keeps a multi-byte character that a chunk splits", async () => {
        const bytes = new TextEncoder().encode('{"t":"é€"}\n');
        const body = new ReadableStream<Uint8Array>({
            start: (controller) => {
                controller.enqueue(bytes.slice(0, 7));
                controller.enqueue(bytes.slice(7));
                controller.close();
            },
        });

        expect(await collect(body)).toStrictEqual(['{"t":"é€"}']);
    });

    it("throws on a line past the cap, whole or still growing", async () => {
        await expect(collect(streamOf(["x".repeat(50), "\n"]), 10)).rejects.toBeInstanceOf(LineTooLongError);
        await expect(collect(streamOf(["x".repeat(6), "x".repeat(6)]), 10)).rejects.toBeInstanceOf(LineTooLongError);
    });

    it("counts bytes, not characters: a multibyte line under the cap in characters is over it", async () => {
        // 8 characters, 16 bytes.
        await expect(collect(streamOf([`${"é".repeat(8)}\n`]), 10)).rejects.toBeInstanceOf(LineTooLongError);
        await expect(collect(streamOf(["é".repeat(4), "é".repeat(4)]), 10)).rejects.toBeInstanceOf(LineTooLongError);
        expect(await collect(streamOf([`${"é".repeat(5)}\n`]), 10)).toStrictEqual(["é".repeat(5)]);
    });

    it("cancels the stream when its signal aborts, ending a read that is waiting", async () => {
        const controller = new AbortController();
        const body = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
        const reading = collect(body.pipeThrough(new TransformStream()));

        expect(await Promise.race([reading.then(() => "ended"), Promise.resolve("waiting")])).toBe("waiting");

        const decoder = new TextDecoder();
        const lines: string[] = [];
        const aborted = (async () => {
            const silent = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });

            for await (const line of readLines(silent, 100, controller.signal)) {
                lines.push(decoder.decode(line));
            }
        })();

        controller.abort();
        await aborted;
        expect(lines).toStrictEqual([]);
    });
});
