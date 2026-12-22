/**
 * The rules of the restore dialog without rendering it: which rows start ticked, what goes to the backend (indexes, never
 * paths), the 200-row cap, the reading of a dry run and of an apply, and when the control is offered at all.
 */
import { describe, expect, it } from "vitest";

import type { ListedCheckpoint, PlanRow } from "./restore-plan";
import { applyOutcomeOf, initialSelection, MAX_PLAN_ROWS, offersRestore, planOutcomeOf, restoredFiles, selectedIndexes, toggled } from "./restore-plan";

const row = (path: string, flags: Partial<PlanRow> = {}): PlanRow => {
    return { conflict: false, edited: false, op: "restore", path, ...flags };
};

const TOKEN = "a".repeat(64);

const checkpoint = (overrides: Partial<ListedCheckpoint> = {}): ListedCheckpoint => {
    return {
        before: { fileCount: 3, status: "recorded" },
        canEdit: true,
        capturedAt: 1,
        messageId: "m1",
        restorable: true,
        state: "ready",
        turnId: "t1",
        ...overrides,
    };
};

describe("initialSelection", () => {
    it("ticks plain rows and leaves edited and conflicting rows unticked", () => {
        const rows = [row("a.ts"), row("b.ts", { edited: true }), row("c.ts", { conflict: true }), row("d.ts", { conflict: true, edited: true }), row("e.ts")];

        expect([...initialSelection(rows)]).toEqual([0, 4]);
    });

    it("ticks nothing for an empty list", () => {
        expect(initialSelection([]).size).toBe(0);
    });
});

describe("toggled", () => {
    it("adds a missing row, removes a ticked one, and never changes the set it was given", () => {
        const before: ReadonlySet<number> = new Set([1]);

        expect([...toggled(before, 2)].toSorted((a, b) => a - b)).toEqual([1, 2]);
        expect([...toggled(before, 1)]).toEqual([]);
        expect([...before]).toEqual([1]);
    });
});

describe("selectedIndexes", () => {
    it("answers sorted distinct indexes inside the list, never a path", () => {
        const answer = selectedIndexes(new Set([0, 2, 4]), 5);

        expect(answer).toEqual([0, 2, 4]);
        expect(answer.every((index) => typeof index === "number")).toBe(true);
    });

    it("drops an index outside the list and a non-integer", () => {
        expect(selectedIndexes(new Set([-1, 0, 1.5, 3, 9]), 4)).toEqual([0, 3]);
    });
});

describe("planOutcomeOf", () => {
    it("waits while the dry run runs or nothing has been read", () => {
        expect(planOutcomeOf(undefined)).toEqual({ kind: "waiting" });
        expect(planOutcomeOf({ state: "running" })).toEqual({ kind: "waiting" });
    });

    it("shows the list and its token once the dry run answered", () => {
        const rows = [row("a.ts")];

        expect(planOutcomeOf({ paths: rows, state: "planned", token: TOKEN })).toEqual({ kind: "list", plan: { rows, token: TOKEN } });
    });

    it("takes a list of exactly the cap and refuses one past it as too many", () => {
        const atCap = Array.from({ length: MAX_PLAN_ROWS }, (_, index) => row(`f${String(index)}.ts`));
        const pastCap = [...atCap, row("one-more.ts")];

        expect(planOutcomeOf({ paths: atCap, state: "planned", token: TOKEN }).kind).toBe("list");
        expect(planOutcomeOf({ paths: pastCap, state: "planned", token: TOKEN })).toEqual({ kind: "too_many" });
    });

    it("reads the backend's too_many refusal as the too-many state", () => {
        expect(planOutcomeOf({ phrase: "too_many", state: "refused" })).toEqual({ kind: "too_many" });
    });

    it("keeps the phrase of any other refusal or failure", () => {
        expect(planOutcomeOf({ phrase: "folder_changed", state: "refused" })).toEqual({ kind: "ended", phrase: "folder_changed" });
        expect(planOutcomeOf({ phrase: "session_running", state: "failed" })).toEqual({ kind: "ended", phrase: "session_running" });
        expect(planOutcomeOf({ phrase: "interrupted", state: "refused" })).toEqual({ kind: "ended", phrase: "interrupted" });
    });

    it("has no list to show for a call that is unknown, cleared, or planned without its token", () => {
        expect(planOutcomeOf({ state: "unknown" })).toEqual({ kind: "unavailable" });
        expect(planOutcomeOf({ state: "cleared" })).toEqual({ kind: "unavailable" });
        expect(planOutcomeOf({ paths: [row("a.ts")], state: "planned" })).toEqual({ kind: "unavailable" });
    });
});

describe("applyOutcomeOf", () => {
    it("is running until the call answers", () => {
        expect(applyOutcomeOf(undefined)).toEqual({ kind: "running" });
        expect(applyOutcomeOf({ state: "running" })).toEqual({ kind: "running" });
    });

    it("keeps the phrase and counts of a restore that put files back", () => {
        expect(applyOutcomeOf({ counts: { restored: 3, skipped: 1 }, phrase: "partly_restored", state: "done" })).toEqual({
            counts: { restored: 3, skipped: 1 },
            kind: "ended",
            phrase: "partly_restored",
        });
    });

    it("keeps the phrase of a refusal and of a failure", () => {
        expect(applyOutcomeOf({ phrase: "folder_changed", state: "refused" })).toEqual({ kind: "ended", phrase: "folder_changed" });
        expect(applyOutcomeOf({ phrase: "no_answer", state: "failed" })).toEqual({ kind: "ended", phrase: "no_answer" });
    });

    it("cannot be read once it is unknown or cleared", () => {
        expect(applyOutcomeOf({ state: "unknown" })).toEqual({ kind: "unavailable" });
        expect(applyOutcomeOf({ state: "cleared" })).toEqual({ kind: "unavailable" });
    });
});

describe("restoredFiles", () => {
    it("is true only for the two phrases that put files back", () => {
        expect(restoredFiles("restored")).toBe(true);
        expect(restoredFiles("partly_restored")).toBe(true);
        expect(restoredFiles("folder_changed")).toBe(false);
        expect(restoredFiles(undefined)).toBe(false);
    });
});

describe("offersRestore", () => {
    it("offers a restore for a ready, restorable checkpoint when the runner reports file rollback", () => {
        expect(offersRestore(true, checkpoint())).toBe(true);
    });

    it("offers nothing without the capability, even for a ready checkpoint", () => {
        expect(offersRestore(false, checkpoint())).toBe(false);
    });

    it("offers nothing without a checkpoint", () => {
        expect(offersRestore(true, undefined)).toBe(false);
    });

    it("offers nothing for a checkpoint that is expired, already restored, or not restorable here", () => {
        expect(offersRestore(true, checkpoint({ state: "expired" }))).toBe(false);
        expect(offersRestore(true, checkpoint({ state: "restored" }))).toBe(false);
        expect(offersRestore(true, checkpoint({ restorable: false }))).toBe(false);
    });
});
