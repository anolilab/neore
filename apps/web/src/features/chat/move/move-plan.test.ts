import { describe, expect, it } from "vitest";

import type { SessionFacts } from "./move-plan";
import {
    canTryAgain,
    isMoving,
    isMovingError,
    moreOf,
    moveMarkerOf,
    moveNoteOf,
    moveOptionOf,
    moveStageOf,
    planOutcomeOf,
    reasonOf,
    sessionFactsOf,
    splitPath,
} from "./move-plan";

const TOKEN = "e".repeat(64);
const counts = { changed: 0, deleted: 0, new: 0 };

describe("planOutcomeOf", () => {
    it("waits for no read and for a waiting one", () => {
        expect(planOutcomeOf(undefined)).toEqual({ kind: "waiting" });
        expect(planOutcomeOf({ state: "waiting" })).toEqual({ kind: "waiting" });
    });

    it("reads a ready plan, drops rows it does not know, and takes counts from the totals", () => {
        const outcome = planOutcomeOf({
            plan: {
                hooks: true,
                more: true,
                rows: [
                    { change: "new", fate: "copied", path: "a.ts" },
                    { change: "odd", fate: "copied", path: "b.ts" },
                    { change: "changed", fate: "stays", path: ".env", why: "secret" },
                ],
                terminals: 2,
                token: TOKEN,
                totals: { copied: { ...counts, new: 300 }, stays: { ...counts, changed: 1 } },
                unnamed: 0,
            },
            state: "ready",
        });

        expect(outcome.kind).toBe("list");

        if (outcome.kind === "list") {
            expect(outcome.plan.rows.map((row) => row.path)).toEqual(["a.ts", ".env"]);
            expect(outcome.plan.totals.copied.new).toBe(300);
            expect(outcome.plan.terminals).toBe(2);
        }
    });

    it("reads a failure as its reason, and anything else as cleared", () => {
        expect(planOutcomeOf({ reason: "no_room", state: "failed" })).toEqual({ kind: "failed", reason: "no_room" });
        expect(planOutcomeOf({ reason: "surprise", state: "failed" })).toEqual({ kind: "failed", reason: "failed" });
        expect(planOutcomeOf({ state: "cleared" })).toEqual({ kind: "cleared" });
        expect(planOutcomeOf({ plan: { rows: [] }, state: "ready" })).toEqual({ kind: "cleared" });
    });
});

describe("the session's marker", () => {
    it("reads the marker, its branch and the facts, and ignores what it does not know", () => {
        expect(moveMarkerOf({ move: { branch: "neore/ab12cd34", reason: "no_room", state: "failed" } })).toEqual({
            branch: "neore/ab12cd34",
            reason: "no_room",
            state: "failed",
        });
        expect(moveMarkerOf({ move: { state: "weird" } })).toBeUndefined();
        expect(moveMarkerOf({})).toBeUndefined();
        expect(sessionFactsOf(undefined)).toBeUndefined();
        expect(sessionFactsOf({ canReopen: true, status: "ended", worktree: { state: "ready" } })).toEqual({
            canReopen: true,
            move: undefined,
            status: "ended",
            worktree: true,
        });
    });

    it("holds the chat only while copying or switching", () => {
        expect(isMoving({ state: "copying" })).toBe(true);
        expect(isMoving({ state: "switching" })).toBe(true);
        expect(isMoving({ state: "failed" })).toBe(false);
        expect(isMoving(undefined)).toBe(false);
    });

    it("reads what the menu is told: a reason disables, null shows nothing", () => {
        expect(moveOptionOf({ canMove: true, remoteAllowEnds: true })).toEqual({ canMove: true, remoteAllowEnds: true });
        expect(moveOptionOf({ canMove: "unsupported_platform", remoteAllowEnds: false })).toEqual({ canMove: "unsupported_platform", remoteAllowEnds: false });
        expect(moveOptionOf(null)).toBeUndefined();
        expect(moveOptionOf(undefined)).toBeUndefined();
    });
});

const facts = (fields: Partial<SessionFacts> = {}): SessionFacts => {
    return { canReopen: false, move: undefined, status: "idle", worktree: false, ...fields };
};

describe("how an accepted move stands", () => {
    const stage = (read: SessionFacts | undefined, over: { graceOver?: boolean; staleFailure?: boolean } = {}) =>
        moveStageOf({ facts: read, graceOver: over.graceOver ?? false, staleFailure: over.staleFailure ?? false }).kind;

    it("follows the marker while it lasts", () => {
        expect(stage(facts({ move: { state: "copying" } }))).toBe("copying");
        expect(stage(facts({ move: { state: "switching" } }))).toBe("switching");
        expect(moveStageOf({ facts: facts({ move: { branch: "b", reason: "no_room", state: "failed" } }), graceOver: false, staleFailure: false })).toEqual({
            branch: "b",
            final: true,
            kind: "failed",
            reason: "no_room",
        });
    });

    it("is not done while the agent is only starting in the worktree: it waits", () => {
        expect(stage(facts({ status: "starting", worktree: true }))).toBe("switching");
    });

    it("is done when the session has a worktree, is past starting and has not ended", () => {
        expect(stage(facts({ status: "idle", worktree: true }))).toBe("done");
        expect(stage(facts({ status: "busy", worktree: true }))).toBe("done");
    });

    it("is a failure when the session in the worktree ended", () => {
        expect(stage(facts({ status: "ended", worktree: true }))).toBe("failed");
    });

    it("is a failure when the chat was put back to reopen in its folder after a failed start", () => {
        expect(stage(facts({ canReopen: true, status: "ended" }))).toBe("failed");
    });

    it("says nothing happened only after the grace, and not before, and not as a final word", () => {
        expect(stage(facts())).toBe("copying");
        expect(stage(facts(), { graceOver: true })).toBe("failed");
        expect(moveStageOf({ facts: facts(), graceOver: true, staleFailure: false })).toMatchObject({ final: false });
        expect(moveStageOf({ facts: facts({ canReopen: true, status: "ended" }), graceOver: false, staleFailure: false })).toMatchObject({
            final: true,
            reason: "session_not_open",
        });
        // Nothing read at all is no verdict.
        expect(stage(undefined, { graceOver: true })).toBe("copying");
    });

    it("does not take the marker an earlier move left for this move's failure", () => {
        expect(stage(facts({ move: { reason: "no_room", state: "failed" } }), { staleFailure: true })).toBe("copying");
        expect(stage(facts({ move: { reason: "no_room", state: "failed" } }), { graceOver: true, staleFailure: true })).toBe("failed");
    });
});

describe("small rules", () => {
    it("counts the files a list leaves out, never below zero", () => {
        expect(moreOf(250, 200)).toBe(50);
        expect(moreOf(5, 6)).toBe(0);
        expect(moreOf(10, 3, 2)).toBe(5);
    });

    it("offers a retry except for reasons a retry cannot change", () => {
        expect(canTryAgain("offline")).toBe(true);
        expect(canTryAgain("already_in_worktree")).toBe(false);
        expect(canTryAgain("unsupported_platform")).toBe(false);
        expect(reasonOf("nope")).toBe("failed");
    });

    it("reads the note, and nothing from a plain switch", () => {
        expect(moveNoteOf({ move: { branch: "neore/ab12cd34", copied: 7, outcome: "moved" } })).toEqual({
            branch: "neore/ab12cd34",
            copied: 7,
            outcome: "moved",
        });
        expect(moveNoteOf({ move: { outcome: "failed" } })).toEqual({ outcome: "failed" });
        expect(moveNoteOf({ mode: "full" })).toBeUndefined();
    });

    it("knows the refusal a send-like call gets while a move runs", () => {
        expect(isMovingError({ code: "CONFLICT", data: { code: "MOVING" } })).toBe(true);
        expect(isMovingError(new Error("x"))).toBe(false);
    });

    it("keeps the file name apart from its folders", () => {
        expect(splitPath("src/orders/totals.ts")).toEqual({ dir: "src/orders/", name: "totals.ts" });
        expect(splitPath("a.ts")).toEqual({ dir: "", name: "a.ts" });
    });
});
