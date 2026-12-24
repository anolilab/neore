/**
 * The thread query stamps each image with the id a media request names it by (`msg:<rowId>:<n>`): the row it is stored in, and its
 * place among that row's media parts, even where the UI merges several rows into one message. An image is stamped only where the
 * resolver would take it (`referenceableImageKey`, which both call).
 */
import { describe, expect, it } from "vitest";

import type { ReferenceFile } from "./message-reference-ids";
import { loadChatFiles, mediaPartsOf, referenceableImageKey, referenceFileIds, stampReferenceIds } from "./message-reference-ids";

const TAIL_A = "00000000-0000-4000-8000-00000000000a";
const TAIL_B = "00000000-0000-4000-8000-00000000000b";
const TAIL_C = "00000000-0000-4000-8000-00000000000c";
const keyOf = (tail: string) => `agent-files/h/${tail}`;

const stored = (tail: string, type: "file" | "image" = "file") =>
    type === "file" ? { data: `storage:${keyOf(tail)}`, type } : { image: `storage:${keyOf(tail)}`, type };
const shown = (tail: string) => ({ type: "file", url: `https://files.test/${keyOf(tail)}?sig=x` }) as { referenceId?: string; type: string; url: string };
const row = (id: string, stepOrder: number, content: unknown[], fileIds?: string[], role = "assistant", status = "success") => {
    return { _id: id, fileIds, message: { content, role }, order: 2, status, stepOrder };
};
const file = (tail: string, extra: Partial<ReferenceFile> = {}): ReferenceFile => {
    return { mediaType: "image/png", storageId: keyOf(tail), ...extra };
};
/** Every file of the page, by id, as stored. */
const FILES = new Map<string, ReferenceFile>([
    ["fA", file(TAIL_A, { nsfwStatus: "safe" })],
    ["fB", file(TAIL_B)],
    ["fC", file(TAIL_C)],
]);

describe("stampReferenceIds", () => {
    it("names an image by the row it is stored in and its place among that row's media parts, past a text part", () => {
        const a = shown(TAIL_A);
        const b = shown(TAIL_B);
        const ui = { order: 2, parts: [{ text: "hi", type: "text" }, a, { text: "more", type: "text" }, b], role: "assistant" };

        stampReferenceIds([ui], [row("r1", 1, [{ text: "hi", type: "text" }, stored(TAIL_A), stored(TAIL_B, "image")], ["fA", "fB"])], FILES);

        expect([a.referenceId, b.referenceId]).toEqual(["msg:r1:0", "msg:r1:1"]);
    });

    it("gives an image of a later row of the same turn that row's id, not a count into the merged message", () => {
        const a = shown(TAIL_A);
        const b = shown(TAIL_B);
        const c = shown(TAIL_C);
        const ui = { order: 2, parts: [a, { text: "x", type: "text" }, b, c], role: "assistant" };
        const rows = [row("r2", 2, [{ text: "x", type: "text" }, stored(TAIL_B), stored(TAIL_C)], ["fB", "fC"]), row("r1", 1, [stored(TAIL_A)], ["fA"])];

        stampReferenceIds([ui], rows, FILES);

        expect([a.referenceId, b.referenceId, c.referenceId]).toEqual(["msg:r1:0", "msg:r2:0", "msg:r2:1"]);
    });

    it("stamps an image whose file was cleared or never judged, and no other", () => {
        const parts = [TAIL_A, TAIL_B, TAIL_C, "d", "e"].map((tail) => shown(tail));
        const files = new Map<string, ReferenceFile>([
            ["f1", file(TAIL_A, { nsfwStatus: "safe" })],
            ["f2", file(TAIL_B)],
            ["f3", file(TAIL_C, { nsfwStatus: "blocked" })],
            ["f4", file("d", { nsfwStatus: "pending" })],
            ["f5", file("e", { nsfwStatus: "failed" })],
        ]);
        const content = [TAIL_A, TAIL_B, TAIL_C, "d", "e"].map((tail) => stored(tail));

        stampReferenceIds([{ order: 2, parts, role: "assistant" }], [row("r1", 1, content, ["f1", "f2", "f3", "f4", "f5"])], files);

        expect(parts.map((part) => part.referenceId)).toEqual(["msg:r1:0", "msg:r1:1", undefined, undefined, undefined]);
    });

    it("stamps nothing where the pairing cannot be shown: a part with no file id, another object, or another count", () => {
        const noFile = shown(TAIL_A);
        const other = shown(TAIL_B);
        const extra = shown(TAIL_A);

        stampReferenceIds([{ order: 2, parts: [noFile], role: "assistant" }], [row("r1", 1, [stored(TAIL_A)], [])], FILES);
        stampReferenceIds([{ order: 2, parts: [other], role: "assistant" }], [row("r1", 1, [stored(TAIL_C)], ["fA"])], FILES);
        stampReferenceIds([{ order: 2, parts: [extra, shown(TAIL_B)], role: "assistant" }], [row("r1", 1, [stored(TAIL_A)], ["fA"])], FILES);

        expect([noFile.referenceId, other.referenceId, extra.referenceId]).toEqual([undefined, undefined, undefined]);
    });

    it("leaves user messages, a turn with no stored row and a user's own attachments alone", () => {
        const mine = shown(TAIL_A);
        const lone = shown(TAIL_B);

        stampReferenceIds([{ order: 2, parts: [mine], role: "user" }], [row("r1", 1, [stored(TAIL_A)], ["fA"], "user")], FILES);
        stampReferenceIds([{ order: 9, parts: [lone], role: "assistant" }], [row("r1", 1, [stored(TAIL_B)], ["fB"])], FILES);

        expect([mine.referenceId, lone.referenceId]).toEqual([undefined, undefined]);
    });

    it("lists the chat files of the rows for one read", () => {
        expect(referenceFileIds([row("r1", 1, [], ["f1", "f2"]), row("r2", 2, [], undefined)])).toEqual(["f1", "f2"]);
    });
});

describe("referenceableImageKey", () => {
    const part = stored(TAIL_A);

    it("answers the file's key for a finished row, an image file the screening cleared, and the file's own part", () => {
        expect(referenceableImageKey({ file: file(TAIL_A), part, rowStatus: "success" })).toBe(keyOf(TAIL_A));
        expect(referenceableImageKey({ file: file(TAIL_A, { nsfwStatus: "safe" }), part, rowStatus: "success" })).toBe(keyOf(TAIL_A));
        expect(
            referenceableImageKey({ file: file(TAIL_A), part: { data: `https://files.test/${keyOf(TAIL_A)}?sig=x`, type: "file" }, rowStatus: "success" }),
        ).toBe(keyOf(TAIL_A));
    });

    it("answers nothing for a row not finished, a file that is missing, discarding, not an image or not cleared, or another object", () => {
        expect(referenceableImageKey({ file: file(TAIL_A), part, rowStatus: "pending" })).toBeNull();
        expect(referenceableImageKey({ file: undefined, part, rowStatus: "success" })).toBeNull();
        expect(referenceableImageKey({ file: file(TAIL_A, { discardingAt: 5 }), part, rowStatus: "success" })).toBeNull();
        expect(referenceableImageKey({ file: file(TAIL_A, { mediaType: "application/pdf" }), part, rowStatus: "success" })).toBeNull();
        expect(referenceableImageKey({ file: file(TAIL_A, { nsfwStatus: "blocked" }), part, rowStatus: "success" })).toBeNull();
        expect(referenceableImageKey({ file: file(TAIL_B), part, rowStatus: "success" })).toBeNull();
    });
});

describe("mediaPartsOf and loadChatFiles", () => {
    it("keeps the file and image parts of a row's content in order, past text and tool parts", () => {
        const parts = mediaPartsOf({ content: [{ text: "x", type: "text" }, stored(TAIL_A), { toolName: "t", type: "tool-call" }, stored(TAIL_B, "image")] });

        expect(parts.map((part) => part.type)).toEqual(["file", "image"]);
        expect(mediaPartsOf({ content: "plain" })).toEqual([]);
        expect(mediaPartsOf(undefined)).toEqual([]);
    });

    it("reads nothing for no ids", async () => {
        await expect(loadChatFiles({ db: {} } as never, [])).resolves.toEqual(new Map());
    });
});
