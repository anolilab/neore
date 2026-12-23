import { describe, expect, it } from "vitest";

import { leftOutCount, planTileRun } from "./media-tile-run";

const items = [
    { id: "msg:r1:0", src: "https://x.test/a.png" },
    { id: "msg:r2:0", src: "https://x.test/b.png" },
];
const mediaTypes = new Map([["msg:r1:0", "image/webp"]]);

describe("planTileRun", () => {
    it("rebuilds a message reference from the gallery's own tile, keeping its order and its type", () => {
        const plan = planTileRun({
            cap: undefined,
            composerReferences: [],
            items,
            mediaTypes,
            record: { referenceIds: ["msg:r2:0", "msg:r1:0"] },
            tileSrc: "https://x.test/t.png",
        });

        expect(plan.references).toEqual([
            { id: "msg:r2:0", mimeType: "image/png", url: "https://x.test/b.png" },
            { id: "msg:r1:0", mimeType: "image/webp", url: "https://x.test/a.png" },
        ]);
        expect(plan.unavailable).toBe(0);
    });

    it("still sends a message reference whose image is gone from the gallery, so the server answers for it", () => {
        const plan = planTileRun({
            cap: undefined,
            composerReferences: [],
            items,
            mediaTypes,
            record: { referenceIds: ["msg:gone:0"] },
            tileSrc: "https://x.test/t.png",
        });

        expect(plan.references).toEqual([{ id: "msg:gone:0", mimeType: "image/png", url: "https://x.test/t.png" }]);
    });

    it("takes a library reference from the composer's own entry for that id, and counts one it cannot rebuild", () => {
        const held = { id: "file:f1", mimeType: "image/jpeg", url: "https://files.test/f1.jpg" };
        const plan = planTileRun({
            cap: undefined,
            composerReferences: [held],
            items,
            mediaTypes,
            record: { referenceIds: ["file:f1", "doc:d9"] },
            tileSrc: "https://x.test/t.png",
        });

        expect(plan.references).toEqual([held]);
        expect(plan.unavailable).toBe(1);
    });

    it("counts what the model's cap leaves out, so the line above the buttons is true", () => {
        const record = { referenceIds: ["msg:r1:0", "msg:r2:0", "msg:r3:0"] };
        const plan = planTileRun({ cap: 1, composerReferences: [], items, mediaTypes, record, tileSrc: "https://x.test/t.png" });

        expect(plan.references).toHaveLength(1);
        expect(plan.dropped).toBe(2);
        expect(leftOutCount(plan)).toBe(2);
        expect(planTileRun({ cap: 0, composerReferences: [], items, mediaTypes, record, tileSrc: "https://x.test/t.png" }).dropped).toBe(3);
    });

    it("counts the library references the record only counts, as not available", () => {
        const plan = planTileRun({
            cap: undefined,
            composerReferences: [],
            items,
            mediaTypes,
            record: { libraryReferences: 2, referenceIds: ["msg:r1:0"] },
            tileSrc: "https://x.test/t.png",
        });

        expect(plan.references).toHaveLength(1);
        expect(leftOutCount(plan)).toBe(2);
    });

    it("never passes the tile's model's own cap, and is empty for a record with no references", () => {
        const record = { referenceIds: ["msg:r1:0", "msg:r2:0"] };

        expect(planTileRun({ cap: 1, composerReferences: [], items, mediaTypes, record, tileSrc: "https://x.test/t.png" }).references).toHaveLength(1);
        expect(planTileRun({ cap: 0, composerReferences: [], items, mediaTypes, record, tileSrc: "https://x.test/t.png" }).references).toEqual([]);
        expect(planTileRun({ cap: undefined, composerReferences: [], items, mediaTypes, record: {}, tileSrc: "https://x.test/t.png" })).toEqual({
            dropped: 0,
            references: [],
            unavailable: 0,
        });
    });
});
