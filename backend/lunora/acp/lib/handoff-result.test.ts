import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { COMPUTER_HANDOFF_REFUSALS, handoffOutputToKeep, isCapture, parseHandoffOutput, reasonOfHandoffWord } from "./handoff-result";

const REFUSALS_SOURCE = join(import.meta.dirname, "../../../../packages/device-core/src/acp_handoff.rs");
const WORD = /"([a-z_]+)"/gu;
const REFUSALS_DECLARATION = /pub const REFUSALS: \[&str; \d+\] = \[([^\]]*)\]/u;
const COUNTS = { changed: 1, deleted: 0, new: 2 };
const TOTALS = { copied: COUNTS, stays: { changed: 0, deleted: 0, new: 0 } };
const PLANNED = {
    commits: 2,
    more: false,
    phrase: "planned",
    rows: [
        { change: "changed", fate: "copied", path: "src/a.ts" },
        { change: "new", fate: "stays", path: "notes.txt", why: "looks_secret" },
        { change: "new", fate: "stays", path: "vault/key.txt", why: "filtered" },
        { change: "new", fate: "stays", path: "film.mov", why: "too_large" },
    ],
    token: "c".repeat(64),
    totals: TOTALS,
    unnamed: 0,
};
const CAPTURED = { commits: 2, phrase: "captured", seal: "d".repeat(32), totals: TOTALS };
const DELETED = { phrase: "deleted" };

describe("what the computer signs for a handoff", () => {
    it("reads each document, rebuilt field by field", () => {
        for (const document of [PLANNED, CAPTURED, DELETED]) {
            expect(parseHandoffOutput(JSON.stringify(document))).toEqual(document);
        }
    });

    it.each([
        ["nothing", undefined],
        ["a bare word", "accepted"],
        ["a commit id beside the counts", JSON.stringify({ ...CAPTURED, commit: "e".repeat(40) })],
        ["a seal of a commit id's length", JSON.stringify({ ...CAPTURED, seal: "e".repeat(40) })],
        ["a list beside a captured answer", JSON.stringify({ ...CAPTURED, rows: [] })],
        ["a delete that says more", JSON.stringify({ ...DELETED, branch: "main" })],
        ["a reason only a move has nowhere", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "stays", path: "a", why: "boring" }] })],
        ["a path out of the folder", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "../a" }] })],
        ["a token that is not a hash", JSON.stringify({ ...PLANNED, token: "abc" })],
    ])("reads %s as no answer", (_name, text) => {
        expect(parseHandoffOutput(text)).toBeUndefined();
    });

    it("keeps only the document of the kind that was asked for, of a completed call whose chat is there", () => {
        const input = (mode: string): string => JSON.stringify({ mode });
        const kept = (mode: string, document: unknown, status: "completed" | "failed" = "completed", live = true): string =>
            handoffOutputToKeep(input(mode), status, JSON.stringify(document), live);

        expect([kept("plan", PLANNED), kept("capture", CAPTURED), kept("delete", DELETED)].every((output) => output !== "")).toBe(true);
        expect([
            kept("capture", PLANNED),
            kept("plan", CAPTURED),
            kept("delete", CAPTURED),
            kept("plan", PLANNED, "failed"),
            kept("plan", PLANNED, "completed", false),
        ]).toEqual(["", "", "", "", ""]);
    });

    it("counts only a capture, or input that cannot be read, as work on the folder", () => {
        expect(['{"mode":"capture"}', "", '{"mode":"plan"}', '{"mode":"delete"}'].map((input) => isCapture(input))).toEqual([true, true, false, false]);
    });

    it("has a reason for every word the computer refuses with, and shows no other text", () => {
        const declared = REFUSALS_DECLARATION.exec(readFileSync(REFUSALS_SOURCE, "utf8"))?.[1] ?? "";

        expect([...declared.matchAll(WORD)].map((match) => match[1])).toEqual([...COMPUTER_HANDOFF_REFUSALS]);
        // `failed` is what is said when nothing better is known: only these words mean it.
        expect(COMPUTER_HANDOFF_REFUSALS.filter((word) => reasonOfHandoffWord(word) === "failed")).toEqual(["failed", "git_failed", "no_thread"]);
        expect(reasonOfHandoffWord("refused: secret_in_commits")).toBe("secret_in_commits");
        expect(reasonOfHandoffWord("The device refused the request: /home/me/app is locked")).toBe("failed");
        expect(reasonOfHandoffWord(undefined)).toBe("failed");
    });
});
