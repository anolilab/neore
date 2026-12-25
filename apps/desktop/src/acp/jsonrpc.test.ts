import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { JsonRpcConnection } from "./jsonrpc";

const frame = (method: string): string => `${JSON.stringify({ jsonrpc: "2.0", method, params: {} })}\n`;

describe("an agent whose input is gone", () => {
    it("rejects a pending request with the agent-exited message, and keeps the write error as its cause", async () => {
        const output = new PassThrough();
        const connection = new JsonRpcConnection(new PassThrough(), output, { notification: vi.fn(), request: async () => 1 });
        const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
        const pending = connection.request("initialize", {});

        output.emit("error", epipe);

        let error: unknown;

        try {
            await pending;
        } catch (error_) {
            error = error_;
        }

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe("the agent exited before reading its input");
        expect((error as Error).cause).toBe(epipe);
    });
});

describe("a closed connection", () => {
    it("reads nothing more, so a line that never ends cannot keep growing", () => {
        const input = new PassThrough();
        const notification = vi.fn();
        const connection = new JsonRpcConnection(input, new PassThrough(), { notification, request: async () => 1 });

        input.write(frame("before"));
        connection.close(new Error("done"));
        expect(input.listenerCount("data")).toBe(0);

        input.write(frame("after"));
        input.emit("data", frame("emitted"));
        expect(notification.mock.calls.map(([method]) => method)).toEqual(["before"]);
    });
});

describe("a long line read in many chunks", () => {
    const connect = () => {
        const input = new PassThrough();
        const notification = vi.fn();
        const connection = new JsonRpcConnection(input, new PassThrough(), { notification, request: async () => 1 });

        return { connection, input, notification };
    };

    it("is searched for its end once per character, not once per chunk", () => {
        const { input, notification } = connect();
        const line = `${JSON.stringify({ jsonrpc: "2.0", method: "big", params: { text: "x".repeat(2_000_000) } })}\n`;
        const chunkSize = 1000;
        const real = String.prototype.indexOf;
        let scanned = 0;
        const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function indexOf(this: string, search: string, from?: number) {
            /* eslint-disable unicorn/no-this-outside-of-class -- the spied method is called on its string */
            // The work of a search that finds nothing is the rest of the string; only the line's own searches are counted.
            if (search === "\n" && this.length >= chunkSize) {
                scanned += this.length - (from ?? 0);
            }

            return real.call(this, search, from);
            /* eslint-enable unicorn/no-this-outside-of-class */
        });

        try {
            for (let at = 0; at < line.length; at += chunkSize) {
                input.emit("data", line.slice(at, at + chunkSize));
            }
        } finally {
            spy.mockRestore();
        }

        expect(notification).toHaveBeenCalledOnce();
        expect((notification.mock.calls[0]?.[1] as { text: string }).text).toHaveLength(2_000_000);
        // Rescanning the growing line per chunk would be about 1000 times the line.
        expect(scanned).toBeLessThanOrEqual(line.length * 2);
    });

    it("keeps multi-byte characters whole across the chunks and across the lines of one chunk", () => {
        const { input, notification } = connect();
        const lines = ["é", "日本語", "😀"].map((text) => frame(text));
        const bytes = Buffer.from(lines.join(""), "utf8");

        // Every split point, including the ones inside a character: the connection decodes the stream, not the chunks.
        for (let cut = 1; cut < bytes.length; cut += 1) {
            notification.mockClear();
            input.write(bytes.subarray(0, cut));
            input.write(bytes.subarray(cut));
            expect(notification.mock.calls.map(([method]) => method)).toEqual(["é", "日本語", "😀"]);
        }
    });

    it("ends the connection when one line passes the limit, however it is cut up, and not for many short lines in one chunk", async () => {
        const { connection, input, notification } = connect();
        const piece = "a".repeat(1024 * 1024);

        input.emit("data", `${frame("short").repeat(50)}`);
        expect(notification).toHaveBeenCalledTimes(50);

        const answer = expect(connection.request("x", {})).rejects.toThrow("the agent sent a message that is too large");

        for (let sent = 0; sent <= 32; sent += 1) {
            input.emit("data", piece);
        }

        await answer;
    });
});
