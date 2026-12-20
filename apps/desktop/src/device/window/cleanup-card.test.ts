import { describe, expect, it } from "vitest";

import { cleanupRows, parseCleanupDate } from "./cleanup-card";

const PATH = /\/(?:home|Users|tmp)\//u;
const item = { branch: "neore/0a1b2c3d", folderId: "0123456789abcdef", id: "0a1b2c3d" };

describe("the rows of the cleanup card", () => {
    it("offers a kept worktree its folder, Keep and the commit, and says what it holds in the core's own words", () => {
        const [row] = cleanupRows({
            kept: [{ ...item, message: "Kept: it holds unsaved work (2 new files). Save or discard it in the folder first." }],
            unlinked: [],
        });

        expect(row?.label).toBe("neore/0a1b2c3d: Kept: it holds unsaved work (2 new files). Save or discard it in the folder first.");
        expect(row?.actions.map((action) => [action.action, action.text])).toEqual([
            ["open", "Open folder"],
            ["keep", "Keep"],
            ["commit", "Commit to the branch and remove"],
        ]);
        expect(row).toMatchObject({ folderId: item.folderId, id: item.id });
    });

    it("offers one nobody can link to a thread Remove and Keep, never the commit, and never removes it on its own", () => {
        const [row] = cleanupRows({ kept: [], unlinked: [item] });

        expect(row?.label).toContain("Not linked to a thread");
        expect(row?.label).toContain("not removed on its own");
        expect(row?.actions.map((action) => action.action)).toEqual(["open", "remove", "keep"]);
    });

    it("lists the kept ones before the unlinked ones, and no row for an empty card", () => {
        const rows = cleanupRows({ kept: [{ ...item, id: "ffeeddcc", message: "m" }], unlinked: [item] });

        expect(rows.map((row) => row.id)).toEqual(["ffeeddcc", "0a1b2c3d"]);
        expect(cleanupRows({ kept: [], unlinked: [] })).toEqual([]);
    });

    it("gives every button a name that says which worktree it is for, and no path anywhere", () => {
        const rows = cleanupRows({ kept: [{ ...item, message: "Kept." }], unlinked: [{ ...item, id: "ffeeddcc" }] });

        for (const row of rows) {
            expect(row.actions.every((action) => action.ariaLabel.includes("neore/0a1b2c3d"))).toBe(true);
            expect(JSON.stringify(row)).not.toMatch(PATH);
        }
    });
});

describe("the date of a development cleanup", () => {
    it("is noon UTC of a real day", () => {
        expect(parseCleanupDate("2026-12-28")).toBe(Date.UTC(2026, 11, 28, 12));
    });

    it.each(["", "28.12.2026", "2026-13-01", "2026-02-30", "2026-1-1", "today", "2026-12-28T00:00"])("is nothing for %j", (text) => {
        expect(parseCleanupDate(text)).toBeUndefined();
    });
});
