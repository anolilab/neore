import { describe, expect, it } from "vitest";

import { restoreRows } from "./checkpoint-restores";

const PATH = /\/(?:home|Users|tmp)\//u;
const none = (): string | undefined => undefined;

describe("the rows under a folder's checkpoints for a restore the app stopped in", () => {
    it("draws nothing, so no button, while nothing is interrupted", () => {
        expect(restoreRows(undefined, none)).toEqual([]);
        expect(restoreRows([], none)).toEqual([]);
    });

    it("offers Finish restore and Undo restore for a restore that stopped", () => {
        const [row] = restoreRows([{ restoreId: "0123456789abcdef", undoable: true }], none);

        expect(row?.actions.map((action) => [action.action, action.text])).toEqual([
            ["finish", "Finish restore"],
            ["undo", "Undo restore"],
        ]);
        expect(row?.label).toContain("stopped half-way");
        expect(row?.restoreId).toBe("0123456789abcdef");
    });

    it("offers only Finish for an undo that was itself cut short", () => {
        const [row] = restoreRows([{ restoreId: "0123456789abcdef", undoable: false }], none);

        expect(row?.actions.map((action) => action.action)).toEqual(["finish"]);
    });

    it("names a worktree's restore by its branch and carries its id, and a path nowhere", () => {
        const rows = restoreRows(
            [
                { restoreId: "0123456789abcdef", undoable: true },
                { restoreId: "fedcba9876543210", undoable: true, worktreeId: "0a1b2c3d" },
            ],
            (id) => (id === "0a1b2c3d" ? "neore/0a1b2c3d" : undefined),
        );

        expect(rows[0]).not.toHaveProperty("worktreeId");
        expect(rows[1]).toMatchObject({ worktreeId: "0a1b2c3d" });
        expect(rows[1]?.label).toContain("on neore/0a1b2c3d");
        expect(rows[1]?.actions[0]?.ariaLabel).toContain("on neore/0a1b2c3d");
        expect(JSON.stringify(rows)).not.toMatch(PATH);
    });
});
