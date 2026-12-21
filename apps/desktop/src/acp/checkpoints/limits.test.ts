import { describe, expect, it, vi } from "vitest";

import { trackedWorlds } from "../testing/checkpoint-world";

vi.mock("./exclude", async (importOriginal) => {
    const original = await importOriginal<typeof import("./exclude")>();

    return { ...original, MAX_FILES: 3 };
});

const world = trackedWorlds();

describe("a capture that is too large", () => {
    it("is not recorded, says why, and tells the folder's switch to go off once", async () => {
        const told: string[] = [];
        const made = world({ onTooLarge: (folderId) => {
                told.push(folderId);
            },
        });

        for (const name of ["a", "b", "c", "d"]) {
            made.write(`${name}.txt`, name);
        }

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" })).toMatchObject({ reason: "too_large", status: "not_recorded" });
        expect(told).toEqual(["f1"]);
        // The turn goes on: the state is listed as not recorded, with no tree.
        const [record] = await made.checkpoints.list(made.root);

        expect(record?.before).toEqual({ reason: "too_large", status: "not_recorded" });
    });
});
