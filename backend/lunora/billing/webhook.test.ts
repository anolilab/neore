import { createHmac } from "node:crypto";

import { createPayment, MemoryPaymentStore } from "@lunora/payment";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCreemAdapter } from "./creem-adapter";
import { isOwnerlessCheckout, subscriptionEventOf } from "./webhook";

describe(subscriptionEventOf, () => {
    it("reads a subscription event", () => {
        const body = JSON.stringify({ eventType: "subscription.active", object: { customer: { id: "cus_1" }, id: "sub_1", metadata: { purchaserId: "u1" } } });

        expect(subscriptionEventOf(body)).toStrictEqual({ customerId: "cus_1", fromCheckout: false, purchaserId: "u1", subscriptionId: "sub_1" });
    });

    it("reads the checkout that started a subscription, which adopts it when its events came first", () => {
        const body = JSON.stringify({
            eventType: "checkout.completed",
            object: { customer: "cus_1", id: "ch_1", metadata: { purchaserId: "u1" }, subscription: { id: "sub_1" } },
        });

        expect(subscriptionEventOf(body)).toStrictEqual({ customerId: "cus_1", fromCheckout: true, purchaserId: "u1", subscriptionId: "sub_1" });
    });

    it("ignores other events and a one-off checkout", () => {
        expect(subscriptionEventOf(JSON.stringify({ eventType: "refund.created", object: { id: "r_1" } }))).toBeUndefined();
        expect(subscriptionEventOf(JSON.stringify({ eventType: "checkout.completed", object: { id: "ch_1" } }))).toBeUndefined();
    });
});

/** Signed Creem events against the installed payment package: which completed checkouts it answers without an owner. */
describe(isOwnerlessCheckout, () => {
    const SECRET = "whsec_test";
    const setup = () => {
        const payments = createPayment({
            adapter: buildCreemAdapter({ apiKey: "creem_key", testMode: "true", webhookSecret: SECRET }),
            authorize: () => true,
            store: new MemoryPaymentStore(),
        });
        const deliver = async (event: object): Promise<boolean> => {
            const body = JSON.stringify(event);
            const signature = createHmac("sha256", SECRET).update(body).digest("hex");
            const response = await payments.handleWebhook(
                new Request("https://internal/webhook", { body, headers: { "creem-signature": signature }, method: "POST" }),
            );

            expect(response.status).toBe(200);

            const parsed = subscriptionEventOf(body);

            return parsed !== undefined && isOwnerlessCheckout(parsed, await response.json());
        };

        return { deliver, payments };
    };

    const subscriptionOf = (metadata: object) => {
        return {
            collection_method: "charge_automatically",
            created_at: "2026-12-01T00:00:00.000Z",
            current_period_end_date: "2027-01-01T00:00:00.000Z",
            current_period_start_date: "2026-12-01T00:00:00.000Z",
            customer: { email: "a@example.test", id: "cus_1", object: "customer" },
            id: "sub_1",
            metadata,
            mode: "test",
            object: "subscription",
            product: { id: "prod_1", object: "product" },
            status: "active",
            updated_at: "2026-12-01T00:00:00.000Z",
        };
    };
    const paid = (metadata: object) => {
        return { created_at: 1_764_547_200_000, eventType: "subscription.paid", id: "evt_paid", object: subscriptionOf(metadata) };
    };
    const completed = (metadata: object) => {
        return {
            created_at: 1_764_547_200_000,
            eventType: "checkout.completed",
            id: "evt_checkout",
            object: {
                customer: { email: "a@example.test", id: "cus_1", object: "customer" },
                id: "ch_1",
                metadata,
                mode: "test",
                object: "checkout",
                order: { amount: 1000, currency: "EUR", id: "ord_1", object: "order", product: "prod_1", status: "paid", type: "recurring" },
                product: { id: "prod_1", object: "product" },
                status: "completed",
                subscription: subscriptionOf(metadata),
            },
        };
    };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each(["checkout first", "subscription first"])("reports a checkout without a recorded token, %s", async (order) => {
        const { deliver } = setup();
        const metadata = { purchaserId: "u1", referenceId: "u1" };

        if (order === "checkout first") {
            await expect(deliver(completed(metadata))).resolves.toBe(true);
            await expect(deliver(paid(metadata))).resolves.toBe(false);
        } else {
            await expect(deliver(paid(metadata))).resolves.toBe(false);
            await expect(deliver(completed(metadata))).resolves.toBe(true);
        }
    });

    it.each(["checkout first", "subscription first"])("reports none for a checkout this app opened, %s, nor for its redelivery", async (order) => {
        const { deliver, payments } = setup();
        const sent: { metadata?: object }[] = [];

        vi.stubGlobal("fetch", async (input: Request) => {
            if (new URL(input.url).pathname.includes("checkouts")) {
                sent.push((await input.json()) as { metadata?: object });

                return Response.json({
                    checkout_url: "https://creem.test/c",
                    id: "ch_1",
                    mode: "test",
                    object: "checkout",
                    product: "prod_1",
                    status: "pending",
                });
            }

            return Response.json({
                country: "DE",
                created_at: "2026-12-01T00:00:00.000Z",
                email: "a@example.test",
                id: "cus_1",
                mode: "test",
                object: "customer",
                updated_at: "2026-12-01T00:00:00.000Z",
            });
        });
        await payments.createCheckout({
            email: "a@example.test",
            metadata: { purchaserId: "u1" },
            mode: "subscription",
            priceId: "prod_1",
            referenceId: "u1",
            successUrl: "https://app.example.test",
        });

        const metadata = sent[0]?.metadata ?? {};
        const events = order === "checkout first" ? [completed(metadata), paid(metadata)] : [paid(metadata), completed(metadata)];

        for (const event of events) {
            await expect(deliver(event)).resolves.toBe(false);
        }

        await expect(deliver(completed(metadata))).resolves.toBe(false);
    });
});
