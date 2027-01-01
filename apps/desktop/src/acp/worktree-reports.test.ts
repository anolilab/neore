import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { WaitingReport } from "./worktree-reports";
import { WorktreeReports } from "./worktree-reports";

const DAY = 24 * 60 * 60 * 1000;
const REPORT: WaitingReport = { at: 1, branch: "feature/mine", commit: "0123456789abcdef0123456789abcdef01234567", deviceId: "dev1", folderId: "f1", id: "0a1b2c3d" };

let folder = "";
const file = (): string => path.join(folder, "worktree-reports.json");

beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "reports-"));
});

afterEach(async () => {
    await rm(folder, { force: true, recursive: true });
});

describe(WorktreeReports, () => {
    it("is there after a restart, until it is dropped", async () => {
        await new WorktreeReports(file()).add(REPORT);

        const after = new WorktreeReports(file());

        await expect(after.waiting(2)).resolves.toStrictEqual([REPORT]);
        await after.drop(REPORT);
        await expect(after.waiting(2)).resolves.toStrictEqual([]);
        await expect(new WorktreeReports(file()).waiting(2)).resolves.toStrictEqual([]);
    });

    it("holds one for each worktree, the last, and a drop of an earlier one leaves it", async () => {
        const reports = new WorktreeReports(file());
        const later = { ...REPORT, at: 2, branch: "other" };

        await Promise.all([reports.add(REPORT), reports.add(later)]);
        await reports.drop(REPORT);
        await expect(reports.waiting(2)).resolves.toStrictEqual([later]);
    });

    it("is bounded in number and age", async () => {
        const reports = new WorktreeReports(file());

        for (let index = 0; index < 105; index += 1) {
            // eslint-disable-next-line no-await-in-loop -- in their order
            await reports.add({ ...REPORT, at: index, id: String(index) });
        }

        const waiting = await reports.waiting(105);

        expect(waiting).toHaveLength(100);
        expect(waiting[0]?.id).toBe("5");
        await expect(reports.waiting(31 * DAY)).resolves.toStrictEqual([]);
        await reports.add({ ...REPORT, at: 31 * DAY });

        const text = await readFile(file(), "utf8");

        expect(JSON.parse(text)).toMatchObject({ reports: [{ at: 31 * DAY }] });
    });

    it("reads nothing from a file that holds something else, and still takes the next", async () => {
        await writeFile(file(), JSON.stringify({ reports: [null, 7, { at: "1", id: "x" }, { ...REPORT, branch: 7 }] }));

        const reports = new WorktreeReports(file());

        await expect(reports.waiting(2)).resolves.toStrictEqual([{ at: 1, deviceId: "dev1", folderId: "f1", id: "0a1b2c3d" }]);
        await reports.add({ ...REPORT, id: "ffeeddcc" });
        await expect(reports.waiting(2)).resolves.toHaveLength(2);
    });
});
