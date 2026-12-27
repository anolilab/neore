import { Writable } from "node:stream";

import { describe, expect, it } from "vitest";

import { dropLinesToClosedOutput } from "./closed-output";

/** A stream whose reader is gone, as Node reports it. */
const failingWith = (code: string): Writable =>
    new Writable({
        write: (_chunk, _encoding, done) => {
            done(Object.assign(new Error(`write ${code}`), { code }));
        },
    });

/** What of a write reaches the process as an uncaught exception. */
const uncaughtOf = async (stream: Writable): Promise<unknown[]> => {
    const caught: unknown[] = [];
    const before = process.listeners("uncaughtException");

    process.removeAllListeners("uncaughtException");
    process.on("uncaughtException", (error) => {
        caught.push(error);
    });

    try {
        stream.write("a line\n");
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    } finally {
        process.removeAllListeners("uncaughtException");

        for (const listener of before) {
            process.on("uncaughtException", listener);
        }
    }

    return caught;
};

describe("a log line to an output that is closed", () => {
    it("is dropped, and any other failure is still an uncaught exception", async () => {
        const closed = failingWith("EPIPE");
        const full = failingWith("ENOSPC");

        dropLinesToClosedOutput([closed, full]);

        await expect(uncaughtOf(closed)).resolves.toEqual([]);
        await expect(uncaughtOf(full)).resolves.toMatchObject([{ code: "ENOSPC" }]);
        await expect(uncaughtOf(failingWith("EPIPE"))).resolves.toMatchObject([{ code: "EPIPE" }]);
    });
});
