import { describe, expect, it } from "vitest";

import { newestOnly, restoreRows } from "./checkpoint-restores";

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

    it("offers only Remove it for a record that cannot be read, and names its file", () => {
        const [row] = restoreRows([{ file: "/data/checkpoints/f1/restore-00000000000000ff.json", restoreId: "00000000000000ff", undoable: false }], none);

        expect(row?.actions.map((action) => [action.action, action.text])).toEqual([["remove", "Remove it"]]);
        expect(row?.label).toContain("restore-00000000000000ff.json");
        expect(row?.label).toContain("cannot be read");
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

describe("a refresh of the interrupted restores", () => {
    /** A read the test settles by hand, so two can overlap and finish in either order. */
    const pending = <Value>() => {
        let settle!: (value: Value) => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const promise = new Promise<Value>((resolve) => {
            settle = resolve;
        });

        return { promise, settle };
    };

    it("keeps the newer answer when an older read finishes after it", async () => {
        const reads = [pending<string>(), pending<string>()];
        const shown: string[] = [];
        const queue = [...reads];
        const refresh = newestOnly(
            async () => await (queue.shift() as ReturnType<typeof pending<string>>).promise,
            (value) => {
                shown.push(value);
            },
        );

        const older = refresh();
        const newer = refresh();

        reads[1]?.settle("after the restore was finished");
        await newer;
        reads[0]?.settle("before the restore was finished");
        await older;

        expect(shown).toEqual(["after the restore was finished"]);
    });

    it("uses an answer nothing newer has started behind", async () => {
        const shown: string[] = [];
        const refresh = newestOnly(
            async () => "latest",
            (value) => {
                shown.push(value);
            },
        );

        await refresh();
        await refresh();

        expect(shown).toEqual(["latest", "latest"]);
    });
});
