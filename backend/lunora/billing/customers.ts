/**
 * The payment store's customer for a subject, written from the paid Creem subscription.
 *
 * Checkout binds a customer only when Creem can bind the buyer's email to one, so the subject's
 * customer is sometimes missing, and sometimes points at a customer that a later subscription
 * replaced. The webhook and the portal both write it through {@link seedCustomer}, so the portal
 * always opens on the customer billing recorded for the subject.
 *
 * It is one mutation, so the erased-reference check and the customer write are one transaction:
 * account deletion cannot interleave between them and leave the customer row behind.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";

/**
 * Point `referenceId`'s Creem customer at `customerId`, unless that would break the store's rules:
 * the reference was erased, or another reference already owns the customer. Returns whether it did.
 *
 * The store keeps one row for each `(provider, referenceId)` and one for each customer id, both as unique indexes, so a seed
 * only ever finds the one row of its reference and points it at `customerId`.
 */
export const seedCustomer = internalMutation
    .input({ customerId: v.string(), referenceId: v.string() })
    .output(v.object({ seeded: v.boolean() }))
    .mutation(async ({ args: { customerId, referenceId }, ctx }) => {
        if (await ctx.db.billingErasures.findFirst({ where: { referenceId } })) {
            return { seeded: false };
        }

        const owner = await ctx.db.payment_customers.findFirst({ where: { provider: "creem", providerCustomerId: customerId } });

        if (owner && owner.referenceId !== referenceId) {
            return { seeded: false };
        }

        const row = await ctx.db.payment_customers.findFirst({ where: { provider: "creem", referenceId } });

        if (!row) {
            await ctx.db.insert("payment_customers", { createdAt: ctx.now, provider: "creem", providerCustomerId: customerId, referenceId });
        } else if (row.providerCustomerId !== customerId) {
            await ctx.db.patch("payment_customers", row._id, { providerCustomerId: customerId });
        }

        return { seeded: true };
    });
