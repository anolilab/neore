import { describe, expect, it } from "vitest";

import type { UIMessage } from "@/lib/agent";

import { piecesOf } from "./host-steer-pieces";

const reply = (parts: unknown[], hostSteers?: { at: number; words: string }[]): UIMessage =>
    ({ id: "m1", parts, role: "assistant", status: "success", ...(hostSteers && { hostSteers }) }) as unknown as UIMessage;

const textOf = (piece: ReturnType<typeof piecesOf>) =>
    piece?.map((entry) =>
        entry.kind === "steer" ? `[${entry.words}]` : entry.message.parts.map((part) => ("text" in part ? part.text : `<${part.type}>`)).join("|"),
    );

describe("a reply the person added words to", () => {
    it("is its text cut where the agent took the words, with a divider for each", () => {
        const pieces = piecesOf(reply([{ text: "on it and then done", type: "text" }], [{ at: 5, words: "go left" }]));

        expect(textOf(pieces)).toEqual(["on it", "[go left]", " and then done"]);
    });

    it("keeps reasoning in front and files and notes behind", () => {
        const pieces = piecesOf(reply([{ text: "why", type: "reasoning" }, { text: "on it", type: "text" }, { type: "file" }], [{ at: 5, words: "go left" }]));

        expect(textOf(pieces)).toEqual(["why", "on it", "[go left]", "<file>"]);
    });

    it("puts words taken before any text first, and past the text at its end", () => {
        const first = piecesOf(reply([{ text: "abc", type: "text" }], [{ at: 0, words: "first" }]));
        const last = piecesOf(reply([{ text: "abc", type: "text" }], [{ at: 99, words: "last" }]));

        expect(textOf(first)).toEqual(["[first]", "abc"]);
        expect(textOf(last)).toEqual(["abc", "[last]"]);
    });

    it("is drawn the ordinary way when it has none", () => {
        expect(piecesOf(reply([{ text: "abc", type: "text" }]))).toBeUndefined();
        expect(piecesOf(reply([{ text: "abc", type: "text" }], []))).toBeUndefined();
    });

    it("keeps the words of a reply that wrote no text, after what it did write", () => {
        const withFile = piecesOf(reply([{ type: "file" }], [{ at: 0, words: "x" }]));
        const withNothing = piecesOf(
            reply(
                [],
                [
                    { at: 0, words: "x" },
                    { at: 0, words: "y" },
                ],
            ),
        );

        expect(textOf(withFile)).toEqual(["<file>", "[x]"]);
        expect(textOf(withNothing)).toEqual(["", "[x]", "[y]"]);
    });

    it("lets only the last piece of a reply still being written stream", () => {
        const streaming = { ...reply([{ text: "on it and then", type: "text" }], [{ at: 5, words: "go left" }]), status: "streaming" } as UIMessage;
        const statuses = piecesOf(streaming)?.flatMap((piece) => (piece.kind === "message" ? [piece.message.status] : []));

        expect(statuses).toEqual(["success", "streaming"]);
    });
});
