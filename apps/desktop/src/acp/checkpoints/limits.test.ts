import { rmSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import type { World } from "../testing/checkpoint-world";
import { trackedWorlds } from "../testing/checkpoint-world";

vi.mock("./exclude", async (importOriginal) => {
    const original = await importOriginal<typeof import("./exclude")>();

    return { ...original, MAX_FILES: 3 };
});

const world = trackedWorlds();

const fill = (made: World, directory: string, count: number): void => {
    for (let n = 0; n < count; n += 1) {
        made.write(`${directory}/f${String(n)}`, "x");
    }
};

describe("a capture that is too large", () => {
    it("is not recorded, says why and where the weight is, and leaves the folder's switch on", async () => {
        const off: string[] = [];
        const made = world({ onOverBudget: (folderId) => {
                off.push(folderId);
            } });

        made.write("a.txt", "a");
        fill(made, ".cache", 6);
        fill(made, "src", 2);

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" })).toMatchObject({ reason: "too_large", status: "not_recorded" });
        // The turn goes on: the state is listed as not recorded, with no tree. The switch is not touched, and the one top-level directory that held most is told to the window.
        expect(off).toEqual([]);
        expect(made.checkpoints.tooLargeNow()).toEqual([{ directory: ".cache", folderId: "f1" }]);

        const [record] = await made.checkpoints.list(made.root);

        expect(record?.before).toEqual({ reason: "too_large", status: "not_recorded" });
    });

    it("names no directory when the files are the folder's own", async () => {
        const made = world();

        for (const name of ["a", "b", "c", "d"]) {
            made.write(`${name}.txt`, name);
        }

        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        expect(made.checkpoints.tooLargeNow()).toEqual([{ folderId: "f1" }]);
    });

    it("records again at the next turn once the tree is ignored, with the switch never having gone off", async () => {
        const made = world({
            onOverBudget: () => {
                made.set.enabled = false;
            },
        });

        made.write("a.txt", "a");

        const first = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        expect(first).toMatchObject({ status: "recorded" });

        // The turn fills a hidden tree and adds the rule for it: the `after` follows the rules of its own `before`, so it still sees the tree.
        made.write(".gitignore", ".cache/\n");
        fill(made, ".cache", 6);
        fill(made, "src", 1);

        expect(await made.checkpoints.afterTurn(made.root, "t1")).toMatchObject({ reason: "too_large", state: "after", status: "not_recorded" });
        expect(made.set.enabled).toBe(true);
        expect(made.checkpoints.tooLargeNow()).toEqual([{ directory: ".cache", folderId: "f1" }]);

        // The next turn reads the rule fresh, so the tree no longer counts.
        const second = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });

        expect(second).toMatchObject({ status: "recorded" });
        expect(made.checkpoints.tooLargeNow()).toEqual([]);
        expect(made.set.enabled).toBe(true);
    });

    it("stays too large turn after turn while the tree is there, and records again once it is gone", async () => {
        const made = world();

        fill(made, "dist", 6);

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" })).toMatchObject({ reason: "too_large", status: "not_recorded" });
        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" })).toMatchObject({ reason: "too_large", status: "not_recorded" });

        rmSync(`${made.folder}/dist`, { force: true, recursive: true });
        made.write("a.txt", "a");

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t3" })).toMatchObject({ status: "recorded" });
        expect(made.checkpoints.tooLargeNow()).toEqual([]);
    });

    it("does not walk the folder a second time for the `after` of a turn whose `before` was too large", async () => {
        const made = world();

        fill(made, "dist", 6);
        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        expect(await made.checkpoints.afterTurn(made.root, "t1")).toBeUndefined();

        const [record] = await made.checkpoints.list(made.root);

        expect(record?.after).toBeUndefined();
    });
});
