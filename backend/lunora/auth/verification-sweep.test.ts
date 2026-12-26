/**
 * The retention sweep of better-auth's one-time tokens: an expired token goes, a live one stays, and a full page schedules the next.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import schema from "../schema";
import { sweepExpiredVerifications, VERIFICATION_SWEEP_PAGE } from "./verification-sweep";

const NOW = 1_800_000_000_000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

const insert = async (identifiers: string[], expiresAt: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (const identifier of identifiers) {
            await ctx.db.insert("verification", {
                createdAt: NOW - 1000,
                expiresAt,
                identifier,
                updatedAt: NOW - 1000,
                value: `{"email":"${identifier}@example.test"}`,
            });
        }
    });
};

const run = async (): Promise<{ deleted: number; identifiers: string[]; scheduled: unknown[] }> =>
    await harness.run(async (ctx: any) => {
        const scheduled: unknown[] = [];

        ctx.scheduler.runAfter = async (_delay: number, reference: unknown) => {
            scheduled.push(reference);
        };

        const deleted = await ctx.runMutation(sweepExpiredVerifications, {});
        const { page } = await ctx.db.verification.findMany({});

        return {
            deleted,
            identifiers: page.map((row: { identifier: string }) => row.identifier).toSorted((a: string, b: string) => a.localeCompare(b)),
            scheduled,
        };
    });

describe("the verification sweep", () => {
    it("deletes an expired token and keeps one that is still valid, without rescheduling a partial page", async () => {
        await insert(["expired"], NOW - 1);
        await insert(["live"], NOW + 60_000);

        await expect(run()).resolves.toStrictEqual({ deleted: 1, identifiers: ["live"], scheduled: [] });
    });

    it("keeps a token that expires at this very moment", async () => {
        await insert(["edge"], NOW);

        await expect(run()).resolves.toMatchObject({ deleted: 0, identifiers: ["edge"] });
    });

    it("schedules the next page when a page comes back full", async () => {
        await insert(
            Array.from({ length: VERIFICATION_SWEEP_PAGE + 1 }, (_unused, index) => `old-${String(index)}`),
            NOW - 1,
        );
        await insert(["live"], NOW + 60_000);

        const first = await run();

        expect(first.deleted).toBe(VERIFICATION_SWEEP_PAGE);
        expect(first.scheduled).toStrictEqual([internal.auth.verification_sweep.sweepExpiredVerifications]);

        await expect(run()).resolves.toStrictEqual({ deleted: 1, identifiers: ["live"], scheduled: [] });
    });
});
