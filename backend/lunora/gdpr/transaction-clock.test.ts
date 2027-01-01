/** An erasure runs in steps of a workflow, so a stamp made in one reads the clock, not the time the action started. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deleteBillingRows } from "../billing/gdpr";
import schema from "../schema";

/** `ctx.now` of a mutation an action calls is the action's start, years back here; the wall clock is ten minutes on. */
const STARTED = 1_700_000_000_000;
const LATER = STARTED + 10 * 60_000;

describe("an erasure step of an action that has run for a while", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        vi.useFakeTimers({ now: LATER, toFake: ["Date"] });
        harness = lunoraTest(schema as never, { now: STARTED });
    });

    afterEach(() => {
        harness.close();
        vi.useRealTimers();
    });

    it("stamps the tombstone of an erased billing reference with the clock", async () => {
        const { handler } = deleteBillingRows as unknown as { handler: (context: object, args: object) => Promise<unknown> };

        await harness.run(async (ctx: any) => await handler(ctx, { erase: true, referenceId: "org-1" }));

        const { page } = await harness.run(async (ctx: any) => await ctx.db.billingErasures.findMany({ where: { referenceId: "org-1" } }));

        expect(page).toMatchObject([{ erasedAt: LATER }]);
    });
});
