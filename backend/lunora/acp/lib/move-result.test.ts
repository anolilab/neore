import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { vMoveReason } from "../validators";
import { COMPUTER_MOVE_REFUSALS, moveOutputToKeep, parseMoveOutput, reasonOfMoveWord } from "./move-result";

const REFUSALS_SOURCE = join(import.meta.dirname, "../../../../packages/device-core/src/acp_move.rs");
const TOKEN = "c".repeat(64);
const WORD = /"([a-z_]+)"/gu;
const REFUSALS_DECLARATION = /pub const REFUSALS: \[&str; \d+\] = \[([^\]]*)\]/u;
const COUNTS = { changed: 1, deleted: 0, new: 2 };
const TOTALS = { copied: COUNTS, stays: { changed: 0, deleted: 0, new: 0 } };
const PLANNED = {
    hooks: true,
    more: false,
    phrase: "planned",
    rows: [
        { change: "changed", fate: "copied", path: "src/a.ts" },
        { change: "new", fate: "stays", path: ".env", why: "secret" },
    ],
    terminals: 0,
    token: TOKEN,
    totals: TOTALS,
    unnamed: 2,
};
const READY = { branch: "neore/0a1b2c3d", phrase: "ready", totals: TOTALS };

describe("what the computer signs for a move", () => {
    it("reads a plan and a ready answer, and rebuilds each field by field", () => {
        expect(parseMoveOutput(JSON.stringify(PLANNED))).toEqual(PLANNED);
        expect(parseMoveOutput(JSON.stringify(READY))).toEqual(READY);
    });

    it.each([
        ["nothing", undefined],
        ["text that is no JSON", "not json"],
        ["an array", "[]"],
        ["a key off the shape", JSON.stringify({ ...READY, extra: 1 })],
        ["a plan with a key of a ready answer", JSON.stringify({ ...PLANNED, branch: "neore/0a1b2c3d" })],
        ["a ready answer with a key of a plan", JSON.stringify({ ...READY, token: TOKEN })],
        ["a phrase off the list", JSON.stringify({ phrase: "moved", totals: TOTALS })],
        ["a token that is not a hash", JSON.stringify({ ...PLANNED, token: "abc" })],
        ["a branch git would refuse", JSON.stringify({ ...READY, branch: "neore/../x" })],
        ["a copied row with a reason", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "a", why: "ignored" }] })],
        ["a row that stays with no reason", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "stays", path: "a" }] })],
        ["a row that stays for a reason off the list", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "stays", path: "a", why: "boring" }] })],
        ["a path out of the folder", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "../a" }] })],
        ["an absolute path", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "/etc/passwd" }] })],
        ["a count that is not a whole number", JSON.stringify({ ...READY, totals: { ...TOTALS, copied: { ...COUNTS, new: 1.5 } } })],
        [
            "more rows than a plan lists",
            JSON.stringify({
                ...PLANNED,
                rows: Array.from({ length: 201 }, (_unused, index) => {
                    return { change: "new", fate: "copied", path: `f${String(index)}` };
                }),
            }),
        ],
        ["a document over the byte cap", JSON.stringify({ ...PLANNED, rows: [{ change: "new", fate: "copied", path: "a".repeat(20_000) }] })],
    ])("refuses %s", (_what, text) => {
        expect(parseMoveOutput(text)).toBeUndefined();
    });

    it("keeps only the kind of document the call asked for, and nothing for a call that failed or a chat that is gone", () => {
        const plan = JSON.stringify({ mode: "plan", sessionId: "s" });
        const apply = JSON.stringify({ mode: "apply", sessionId: "s" });

        expect(moveOutputToKeep(plan, "completed", JSON.stringify(PLANNED), true)).toBe(JSON.stringify(PLANNED));
        expect(moveOutputToKeep(plan, "completed", JSON.stringify(READY), true)).toBe("");
        expect(moveOutputToKeep(apply, "completed", JSON.stringify(READY), true)).toBe(JSON.stringify(READY));
        expect(moveOutputToKeep(apply, "completed", JSON.stringify(PLANNED), true)).toBe("");
        expect(moveOutputToKeep(plan, "failed", JSON.stringify(PLANNED), true)).toBe("");
        expect(moveOutputToKeep(plan, "completed", JSON.stringify(PLANNED), false)).toBe("");
        expect(moveOutputToKeep("not json", "completed", JSON.stringify(PLANNED), true)).toBe("");
    });
});

describe("the reason a move ends with", () => {
    it("maps every word the computer refuses with to the reason the web words, and anything else to failed", () => {
        const table = Object.fromEntries(COMPUTER_MOVE_REFUSALS.map((word) => [word, reasonOfMoveWord(word)]));

        expect(table).toEqual({
            already_in_worktree: "already_in_worktree",
            changed_since: "changed_since",
            copy_failed: "failed",
            deadline: "timed_out",
            failed: "failed",
            git_failed: "failed",
            interrupted: "interrupted",
            no_room: "no_room",
            no_thread: "failed",
            not_a_repository: "not_a_repository",
            not_idle: "turn_running",
            other_chat_running: "other_chat_running",
            session_gone: "session_not_open",
            too_many_changes: "too_many_changes",
            too_many_worktrees: "too_many_worktrees",
            unsafe_state: "unsafe_state",
            unsupported_platform: "unsupported_platform",
            work_running: "work_running",
            worktree_failed: "failed",
            worktree_taken: "failed",
        });

        // What the core refuses with before the desktop is asked.
        expect(reasonOfMoveWord("not_enabled")).toBe("not_enabled");
        expect(reasonOfMoveWord("session_not_open")).toBe("session_not_open");
        expect(reasonOfMoveWord("not approved on this computer")).toBe("unsupported");
        expect(reasonOfMoveWord("/home/me/secret went wrong")).toBe("failed");
        expect(reasonOfMoveWord("constructor")).toBe("failed");
        expect(reasonOfMoveWord(undefined)).toBe("failed");

        for (const reason of Object.values(table)) {
            expect(vMoveReason.safeParse(reason).ok).toBe(true);
        }
    });

    // The computer's half is a separate change: until its source is on this branch the pin shows as skipped (never as passed), and runs once it is merged.
    it.skipIf(!existsSync(REFUSALS_SOURCE))(
        "is the refusal list of the computer's core, in step (skipped until packages/device-core/src/acp_move.rs is on this branch)",
        () => {
            const block = REFUSALS_DECLARATION.exec(readFileSync(REFUSALS_SOURCE, "utf8"))?.[1] ?? "";
            const words = [...block.matchAll(WORD)].map((match) => match[1]);

            expect(words).toEqual([...COMPUTER_MOVE_REFUSALS]);
        },
    );
});
