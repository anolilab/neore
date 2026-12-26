import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { heldInstall, heldInstallForShardWrite, STALE } from "./held-install";
import { createInstallRow } from "./install-steps";
import { SHARD_WRITE_MIN_LEFT_MS } from "./logic";

// The registry is lazy: a function is registered only once its module has been evaluated.
const { loadAllFunctions } = await import("../_generated/functions");

await loadAllFunctions();

const OWNER = "owner-a";

describe("held install lease checks", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        harness.close();
    });

    const install = async () =>
        await harness.run(async (context: any) => {
            const first = await context.runMutation(createInstallRow, {
                contentHash: "a".repeat(64),
                pluginSlug: "daily-brief",
                userId: OWNER,
                version: "1.0.0",
            });
            const row = await context.db.pluginInstalls.findFirst({ where: { _id: first.installId } });

            return { generation: first.generation as number, installId: first.installId, leaseUntil: row.leaseUntil as number, now: context.now as number };
        });

    it("refuses once the clock passes the lease, though the context's own time (an action's start) is before it", async () => {
        const held = await install();

        // The context was built before the lease ran out; the clock is past it when the write runs.
        expect(held.now).toBeLessThan(held.leaseUntil);
        vi.spyOn(Date, "now").mockReturnValue(held.leaseUntil + 1);

        await expect(harness.run(async (context: any) => await heldInstall(context, held.installId, held.generation))).rejects.toThrow(STALE);
    });

    it("refuses a shard write inside the margin before the lease ends, by the clock", async () => {
        const held = await install();

        vi.spyOn(Date, "now").mockReturnValue(held.leaseUntil - SHARD_WRITE_MIN_LEFT_MS + 1);

        await expect(harness.run(async (context: any) => await heldInstallForShardWrite(context, held.installId, held.generation))).rejects.toThrow(STALE);
        await expect(harness.run(async (context: any) => await heldInstall(context, held.installId, held.generation))).resolves.toMatchObject({
            _id: held.installId,
        });
    });
});
