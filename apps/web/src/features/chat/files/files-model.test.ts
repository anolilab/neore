import { describe, expect, it } from "vitest";

import { blockOfError, blockOfTicketReason, joinRel, languageOf, readList, readSearch, readView } from "./files-model";

describe("blockOfError", () => {
    it.each([
        ["Error invoking remote method 'x': Error: you declined showing files of this folder for this app run; restart Neore to be asked again", "declined"],
        ["too many requests; try again in a moment", "rate_limited"],
        ["Error: the files view is switched off for this folder", "off"],
        ["Error: that session is not open on this computer", "ended"],
        ["the session or the switch changed while the file was read", "refused"],
        ["something nobody planned for", "refused"],
    ])("reads %j as %s", (message, block) => {
        expect(blockOfError(new Error(message))).toBe(block);
    });

    it("treats a rejection that is not an error as refused", () => {
        expect(blockOfError("declined")).toBe("refused");
    });
});

describe("blockOfTicketReason", () => {
    it("words every reason the backend gives, the switch as off", () => {
        expect(["ended", "outdated", "starting", "switched_off", "unpaired"].map((reason) => blockOfTicketReason(reason as never))).toEqual([
            "ended",
            "outdated",
            "starting",
            "off",
            "refused",
        ]);
    });
});

describe("readList", () => {
    it("keeps the entries it understands and drops the rest", () => {
        const answer = readList({
            entries: [
                { hidden: null, kind: "file", name: "a.ts", size: 3 },
                { hidden: "secret", kind: "file", name: ".env", size: 9 },
                { kind: "dir" },
                { kind: "socket", name: "x", size: 0 },
                "nope",
            ],
            next: "a.ts",
            truncated: true,
        });

        expect(answer.page?.entries).toEqual([
            { hidden: false, kind: "file", name: "a.ts", size: 3 },
            { hidden: true, kind: "file", name: ".env", size: 9 },
        ]);
        expect(answer.page).toMatchObject({ next: "a.ts", truncated: true });
    });

    it("reads a refusal and a reply that is not a listing", () => {
        expect(readList({ kind: "refused", reason: "not_found" })).toEqual({ refused: "not_found" });
        expect(readList({ kind: "refused", reason: "made-up" })).toEqual({ refused: "unreadable" });
        expect(readList("text")).toEqual({ refused: "unreadable" });
        expect(readList({ entries: "no" })).toEqual({ refused: "unreadable" });
    });
});

describe("readSearch", () => {
    it("keeps paths and says when the walk was cut", () => {
        expect(readSearch({ paths: ["a/b.ts", 4], truncated: true })).toEqual({ paths: ["a/b.ts"], truncated: true });
        expect(readSearch({ kind: "refused", reason: "path" })).toEqual({ refused: "path" });
    });
});

describe("readView", () => {
    const bytes = new TextEncoder().encode("hello");

    it("reads text and keeps the notice that it was cut", () => {
        expect(readView({ kind: "text", size: 9, truncated: true }, bytes)).toEqual({ kind: "text", size: 9, text: "hello", truncated: true });
    });

    it("shows an image only for a type the core named, otherwise as binary", () => {
        expect(readView({ kind: "image", mime: "image/png", size: 5 }, bytes)).toMatchObject({ kind: "image", mime: "image/png" });
        expect(readView({ kind: "image", mime: "image/svg+xml", size: 5 }, bytes)).toEqual({ kind: "binary", size: 5 });
        expect(readView({ kind: "image", mime: "image/png", size: 5 }, undefined)).toEqual({ kind: "binary", size: 5 });
    });

    it("reads a PDF, a binary file and a refusal; anything else is a file that cannot be shown", () => {
        expect(readView({ kind: "pdf", size: 5 }, bytes)).toMatchObject({ kind: "pdf" });
        expect(readView({ kind: "binary", size: 7 }, undefined)).toEqual({ kind: "binary", size: 7 });
        expect(readView({ kind: "refused", reason: "too_large", size: 99 }, undefined)).toEqual({ kind: "refused", reason: "too_large", size: 99 });
        expect(readView(null, undefined)).toEqual({ kind: "refused", reason: "unreadable", size: 0 });
    });
});

describe("paths and languages", () => {
    it("joins with forward slashes and names a language by extension, none for a dotfile", () => {
        expect(joinRel("", "a.ts")).toBe("a.ts");
        expect(joinRel("src/lib", "a.ts")).toBe("src/lib/a.ts");
        expect(languageOf("src/a.TS")).toBe("typescript");
        expect(languageOf(".gitignore")).toBe("text");
        expect(languageOf("a.constructor")).toBe("text");
        expect(languageOf("Makefile")).toBe("text");
    });
});
