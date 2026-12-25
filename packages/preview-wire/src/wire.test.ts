import { describe, expect, it } from "vitest";

import type { HeaderList, OpenHead } from "./frames";
import {
    closePayload,
    creditPayload,
    decodeFrame,
    encodeFrame,
    headPayload,
    INITIAL_CREDIT,
    isTarget,
    MessageJoiner,
    messagePieces,
    readAnswer,
    readClose,
    readNumber,
    readOpen,
    ReceiveWindow,
    sendableHeaders,
    SendWindow,
} from "./frames";
import { createShareId, isShareId, isViewer, mintTicket, mintViewer, readTicket, TICKET_MS } from "./tickets";

const encoder = new TextEncoder();
const open: OpenHead = { body: false, headers: [["accept", "*/*"]], kind: "http", method: "GET", path: "/a?b=1" };

describe("a frame", () => {
    it("survives the way, and is these bytes on both sides", () => {
        const bytes = encodeFrame("credit", 258, creditPayload(7));

        expect([...bytes]).toEqual([6, 0, 0, 1, 2, 0, 0, 0, 7]);

        const frame = decodeFrame(bytes.buffer);

        expect(frame).toMatchObject({ stream: 258, type: "credit" });
        expect(readNumber(frame?.payload ?? new Uint8Array())).toBe(7);
        // As Node hands a message over: a window into a larger buffer.
        expect(decodeFrame(new Uint8Array([9, 9, 9, ...bytes]).subarray(3))).toMatchObject({ stream: 258, type: "credit" });
    });

    it("is nothing when it is not whole, not known or too large", () => {
        for (const message of [
            "text",
            null,
            new Uint8Array(),
            new Uint8Array(4),
            new Uint8Array([0, 0, 0, 0, 0]),
            new Uint8Array([12, 0, 0, 0, 0]),
            new Uint8Array(200_000).fill(3),
        ]) {
            expect(decodeFrame(message)).toBeUndefined();
        }
    });

    it("never throws, whatever arrives", () => {
        for (let round = 0; round < 2000; round += 1) {
            const bytes = crypto.getRandomValues(new Uint8Array(round % 64));

            bytes[0] = round % 13;

            const { payload = new Uint8Array() } = decodeFrame(bytes) ?? {};

            expect(() => [readOpen(payload), readAnswer(payload), readClose(payload), readNumber(payload)]).not.toThrow();
        }
    });
});

describe("the head of a stream", () => {
    it("names a path on the one server, and never another", () => {
        expect(readOpen(headPayload(open) as Uint8Array)).toEqual(open);

        for (const path of ["//evil.example/x", "http://evil.example/", "x", "", "/a b", "/a\r\nHost: evil", `/${"a".repeat(8192)}`, "/ü"]) {
            expect(isTarget(path)).toBe(false);
            expect(readOpen(encoder.encode(JSON.stringify({ ...open, path })))).toBeUndefined();
        }

        for (const method of ["CONNECT", "TRACE", "get", "GET /", ""]) {
            expect(readOpen(encoder.encode(JSON.stringify({ ...open, method })))).toBeUndefined();
        }
    });

    it("takes no header that could end its line, and leaves out those that cannot travel", () => {
        const bad: HeaderList = [
            ["x", "a\r\nb: c"],
            ["x y", "a"],
            ["x", "日本"],
        ];

        for (const header of bad) {
            expect(readOpen(encoder.encode(JSON.stringify({ ...open, headers: [header] })))).toBeUndefined();
            expect(readAnswer(encoder.encode(JSON.stringify({ headers: [header], status: 200 })))).toBeUndefined();
        }

        expect(sendableHeaders([...bad, ["x", "é"]])).toEqual([["x", "é"]]);
    });

    it("is refused when it is too large, or its status is none", () => {
        expect(headPayload({ headers: [["x", "a".repeat(140_000)]], status: 200 })).toBeUndefined();

        for (const status of [0, 100, 600, 200.5, "200"]) {
            expect(readAnswer(encoder.encode(JSON.stringify({ headers: [], status })))).toBeUndefined();
        }
    });
});

describe("a WebSocket's message", () => {
    it("is put together again from its pieces, an empty one too", () => {
        const joiner = new MessageJoiner(1_000_000);

        for (const message of [new Uint8Array(200_000).fill(7), new Uint8Array()]) {
            const results = messagePieces(message).map((piece) => joiner.add("binary", piece));

            expect(results.at(-1)).toEqual(message);
            expect(results.slice(0, -1).every((result) => result === undefined)).toBe(true);
        }
    });

    it("is refused when it is too long, mixed or no piece", () => {
        expect(new MessageJoiner(10).add("text", new Uint8Array(12))).toBe(false);
        expect(new MessageJoiner(10).add("text", new Uint8Array())).toBe(false);

        // An unfinished piece that is not full: a million of them would be free.
        expect(new MessageJoiner(10).add("text", new Uint8Array([0]))).toBe(false);

        const joiner = new MessageJoiner(1_000_000);
        const [first = new Uint8Array()] = messagePieces(new Uint8Array(100_000));

        expect(joiner.add("text", first)).toBeUndefined();
        expect(joiner.add("binary", new Uint8Array([1, 1]))).toBe(false);
    });

    it("ends with a code a program may send", () => {
        expect(readClose(closePayload(4001, "bye"))).toEqual({ code: 4001, reason: "bye" });
        expect(readClose(closePayload(1006, "x"))).toEqual({ code: 1000, reason: "x" });
        expect(readClose(new Uint8Array([1]))).toEqual({ code: 1000, reason: "" });
    });
});

describe("credit", () => {
    it("holds a sender until there is some, and lets it go at the end", async () => {
        const window = new SendWindow();

        await expect(window.take(INITIAL_CREDIT + 5)).resolves.toBe(INITIAL_CREDIT);

        const waiting = window.take(10);

        expect(window.grant(4)).toBe(true);
        await expect(waiting).resolves.toBe(4);
        // More than was used, none, and no number.
        expect([INITIAL_CREDIT + 1, 0, undefined].map((bytes) => window.grant(bytes))).toEqual([false, false, false]);

        const last = window.take(1);

        window.close();
        await expect(last).resolves.toBe(0);
    });

    it("knows a sender that takes more than it was given", () => {
        const window = new ReceiveWindow();

        expect(window.take(INITIAL_CREDIT)).toBe(true);
        window.give(3);
        expect(window.take(3)).toBe(true);
        expect(window.take(1)).toBe(false);
    });
});

describe("a ticket", () => {
    const key = "k".repeat(32);

    it("is good for one share, one kind, thirty seconds and one key", async () => {
        const share = createShareId();
        const text = await mintTicket(key, { kind: "viewer", share, subject: "owner" }, 1000);
        const read = async (more: { key?: string; kind?: "tunnel"; now?: number; share?: string; text?: string } = {}) =>
            await readTicket(more.key ?? key, more.text ?? text, { kind: more.kind ?? "viewer", share: more.share ?? share }, more.now ?? 1000);

        await expect(read()).resolves.toMatchObject({ expiresAt: 1000 + TICKET_MS, kind: "viewer", share, subject: "owner" });
        await expect(read({ kind: "tunnel" })).resolves.toBeUndefined();
        await expect(read({ share: createShareId() })).resolves.toBeUndefined();
        await expect(read({ now: 1000 + TICKET_MS })).resolves.toBeUndefined();
        await expect(read({ now: 1000 - 2 * TICKET_MS })).resolves.toBeUndefined();
        await expect(read({ key: "x".repeat(32) })).resolves.toBeUndefined();

        for (const forged of ["", ".", "a.b", `${text}.x`, `${text.slice(0, -2)}AA`, `x${text}`, "a".repeat(5000)]) {
            await expect(read({ text: forged })).resolves.toBeUndefined();
        }
    });

    it("turns into a word for one share, which nobody else can make", async () => {
        const share = createShareId();
        const word = await mintViewer(key, share);

        await expect(isViewer(key, share, word)).resolves.toBe(true);
        await expect(isViewer(key, createShareId(), word)).resolves.toBe(false);
        await expect(isViewer("x".repeat(32), share, word)).resolves.toBe(false);

        for (const forged of ["", ".", "a.b", `x${word}`, `${word}.x`, "a".repeat(300)]) {
            await expect(isViewer(key, share, forged)).resolves.toBe(false);
        }
    });

    it("is not made with a short key", async () => {
        await expect(mintTicket("short", { kind: "viewer", share: createShareId(), subject: "o" }, 0)).rejects.toThrow("32");
    });

    it("names a share by a random label of a host name", () => {
        const ids = Array.from({ length: 200 }, () => createShareId());

        expect(ids.every((id) => isShareId(id))).toBe(true);
        expect(new Set(ids).size).toBe(200);
        expect(isShareId("tunnel")).toBe(false);
        expect(new Set(ids.join("")).size).toBe(32);
    });
});
