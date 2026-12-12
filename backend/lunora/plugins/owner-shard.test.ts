import { describe, expect, it, vi } from "vitest";

import { releaseWhileMerging } from "./owner-shard";

const RE_READ_FAILED = /read failed/;

const ctxWith = (findMany: () => Promise<unknown>) => ({ db: { accountMoves: { findMany } } }) as never;

describe(releaseWhileMerging, () => {
    it("takes the claim back and passes the error on when the marker read throws", async () => {
        const undo = vi.fn(async () => {});

        await expect(
            releaseWhileMerging(
                ctxWith(async () => {
                    throw new Error("read failed");
                }),
                "user-1",
                undo,
            ),
        ).rejects.toThrow(RE_READ_FAILED);
        expect(undo).toHaveBeenCalledOnce();
    });

    it("keeps the claim when no merge is running", async () => {
        const undo = vi.fn(async () => {});

        await releaseWhileMerging(
            ctxWith(async () => {
                return { page: [] };
            }),
            "user-1",
            undo,
        );

        expect(undo).not.toHaveBeenCalled();
    });
});
