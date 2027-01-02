/**
 * `seedCustomer` over the test harness, whose `ctx.db` refuses a second row under a unique index the way the shard does: the payment
 * store keeps one customer for each `(provider, referenceId)`, and a customer id belongs to one reference.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { seedCustomer } from "./customers";
import { deleteBillingRows } from "./gdpr";

// eslint-disable-next-line sonarjs/redundant-type-aliases -- the harness hands a handler its own untyped context
type Ctx = any;
type Seed = { customerId: string; referenceId: string };

const seed = async (ctx: Ctx, args: Seed) =>
    await (seedCustomer as unknown as { handler: (ctx: Ctx, args: Seed) => Promise<{ seeded: boolean }> }).handler(ctx, args);

describe("seedCustomer", () => {
    let harness: ReturnType<typeof lunoraTest>;

    const customers = async () => {
        const { page } = await harness.run(async (ctx: Ctx) => await ctx.db.payment_customers.findMany({}));

        return (page as { providerCustomerId: string; referenceId: string }[]).map(({ providerCustomerId, referenceId }) => {
            return { providerCustomerId, referenceId };
        });
    };

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("records the customer for a reference that has none", async () => {
        expect.assertions(2);

        await expect(harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }))).resolves.toStrictEqual({ seeded: true });
        await expect(customers()).resolves.toStrictEqual([{ providerCustomerId: "cus_1", referenceId: "u1" }]);
    });

    it("points the one row of a reference at a newer customer, and leaves it alone when it already holds it", async () => {
        expect.assertions(2);

        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }));
        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }));
        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_2", referenceId: "u1" }));

        await expect(customers()).resolves.toStrictEqual([{ providerCustomerId: "cus_2", referenceId: "u1" }]);
        await expect(harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_2", referenceId: "u1" }))).resolves.toStrictEqual({ seeded: true });
    });

    it("refuses a customer that another reference owns, and changes nothing", async () => {
        expect.assertions(2);

        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }));

        await expect(harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u2" }))).resolves.toStrictEqual({ seeded: false });
        await expect(customers()).resolves.toStrictEqual([{ providerCustomerId: "cus_1", referenceId: "u1" }]);
    });

    it("refuses an erased reference", async () => {
        expect.assertions(2);

        await harness.run(async (ctx: Ctx) => await ctx.db.insert("billingErasures", { erasedAt: 1, referenceId: "u1" }));

        await expect(harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }))).resolves.toStrictEqual({ seeded: false });
        await expect(customers()).resolves.toStrictEqual([]);
    });

    it("ends with one customer when two first seeds of a reference run at once", async () => {
        expect.assertions(2);

        const outcomes = await Promise.all([
            harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" })),
            harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" })),
        ]);

        expect(outcomes).toStrictEqual([{ seeded: true }, { seeded: true }]);
        await expect(customers()).resolves.toStrictEqual([{ providerCustomerId: "cus_1", referenceId: "u1" }]);
    });

    it("is undone by the erasure of the reference, which leaves the customers of other references", async () => {
        expect.assertions(2);

        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_1", referenceId: "u1" }));
        await harness.run(async (ctx: Ctx) => await seed(ctx, { customerId: "cus_2", referenceId: "u2" }));

        await expect(
            harness.run(
                async (ctx: Ctx) =>
                    await (deleteBillingRows as unknown as { handler: (ctx: Ctx, args: object) => Promise<unknown> }).handler(ctx, {
                        erase: true,
                        referenceId: "u1",
                    }),
            ),
        ).resolves.toStrictEqual({ hasMore: false });
        await expect(customers()).resolves.toStrictEqual([{ providerCustomerId: "cus_2", referenceId: "u2" }]);
    });
});
