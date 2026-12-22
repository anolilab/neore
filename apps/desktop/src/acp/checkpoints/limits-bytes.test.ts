import { rmSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { trackedWorlds } from "../testing/checkpoint-world";

vi.mock("./exclude", async (importOriginal) => {
    const original = await importOriginal<typeof import("./exclude")>();

    return { ...original, MAX_NEW_BYTES: 100 };
});

const world = trackedWorlds();

describe("a capture that writes more new bytes than it may", () => {
    it("names the directory that held most of them, keeps the switch on, and records again once it is gone", async () => {
        const off: string[] = [];
        const made = world({ onOverBudget: (folderId) => {
                off.push(folderId);
            } });

        made.write("small.txt", "tiny");
        made.write("big/one", "1".repeat(60));
        made.write("big/two", "2".repeat(60));

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" })).toMatchObject({ reason: "too_large", status: "not_recorded" });
        expect(made.checkpoints.tooLargeNow()).toEqual([{ directory: "big", folderId: "f1" }]);
        expect(off).toEqual([]);

        rmSync(`${made.folder}/big`, { force: true, recursive: true });

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" })).toMatchObject({ status: "recorded" });
        expect(made.checkpoints.tooLargeNow()).toEqual([]);
    });
});
