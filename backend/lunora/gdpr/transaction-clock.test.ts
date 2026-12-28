/** The erasure code reads the clock of its transaction (`ctx.now`), so a stamp follows an injected one. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { deleteBillingRows } from "../billing/gdpr";
import schema from "../schema";

/** Years before the wall clock: a read of `Date.now()` instead of `ctx.now` gives another answer. */
const FIXED = 1_700_000_000_000;

describe("the clock of a transaction", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("stamps the tombstone of an erased billing reference with it", async () => {
        const { handler } = deleteBillingRows as unknown as { handler: (context: object, args: object) => Promise<unknown> };

        await harness.run(async (ctx: any) => await handler({ ...ctx, now: FIXED }, { erase: true, referenceId: "org-1" }));

        const { page } = await harness.run(async (ctx: any) => await ctx.db.billingErasures.findMany({ where: { referenceId: "org-1" } }));

        expect(page).toMatchObject([{ erasedAt: FIXED }]);
    });
});
