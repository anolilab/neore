/**
 * What `processCreemWebhook` does around the payment package's claim of an event: the package marks an event done before the tier is written, so a
 * redelivery after a failed tier write answers "duplicate" and must still write it, and a delivery that meets a live claim writes nothing.
 * The store is the real one over the engine's SQLite and our schema (`payment-store.test.ts`).
 */
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { createDatabasePaymentStore, createPayment, lunoraDatabaseToPaymentDatabase, webhookResponse } from "@lunora/payment";
import { createShardCtxDb, runShardMigrations, type SqlExec } from "@lunora/shard-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import schema from "../schema";
import { buildCreemAdapter } from "./creem-adapter";

vi.mock("./products", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./products")>()),
        planProducts: () => {
            return { pro: "prod_1", team: "prod_team" };
        },
    };
});

const { processCreemWebhook } = await import("./webhook");

const SECRET = "whsec_test";

type Row = Record<string, unknown>;
type Call = { args: Row; ref: unknown };

const sqlOn = (connection: DatabaseSync): SqlExec => {
    const exec = (query: string, ...parameters: unknown[]) => {
        const rows = connection.prepare(query).all(...(parameters as never[])) as Row[];

        return { one: () => rows[0] as Row, [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
    };

    return { exec } as unknown as SqlExec;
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

let connection: DatabaseSync;
let payments: ReturnType<typeof createPayment>;
let store: ReturnType<typeof createDatabasePaymentStore>;
let calls: Call[];
let failTierWrite: boolean;
let event: object;

/** The paid event of a checkout this app opened: the package adopts the subscription's reference only through the token that checkout recorded. */
const openCheckout = async (): Promise<void> => {
    const sent: { metadata?: object }[] = [];

    vi.stubGlobal("fetch", async (input: Request) => {
        if (new URL(input.url).pathname.includes("checkouts")) {
            sent.push((await input.json()) as { metadata?: object });

            return Response.json({ checkout_url: "https://creem.test/c", id: "ch_1", mode: "test", object: "checkout", product: "prod_1", status: "pending" });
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
    vi.unstubAllGlobals();

    event = { created_at: 1_764_547_200_000, eventType: "subscription.paid", id: "evt_paid", object: subscriptionOf(sent[0]?.metadata ?? {}) };
};

const run = async () => {
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", SECRET).update(body).digest("hex");
    const ctx = {
        payments,
        runMutation: async (ref: unknown, args: Row) => {
            calls.push({ args, ref });

            if (ref === internal.auth.billing.applyCreemSubscription && failTierWrite) {
                throw new Error("the tier write failed");
            }

            return { seeded: true };
        },
        runQuery: async () => false,
    };

    return await (processCreemWebhook as unknown as { handler: (ctx: unknown, args: Row) => Promise<{ applied: boolean; status: number }> }).handler(ctx, {
        body,
        signature,
    });
};

const callsTo = (ref: unknown) => calls.filter((call) => call.ref === ref);

beforeEach(async () => {
    connection = new DatabaseSync(":memory:");

    const sql = sqlOn(connection);

    runShardMigrations(sql, schema as never);
    store = createDatabasePaymentStore(lunoraDatabaseToPaymentDatabase(createShardCtxDb({ schema: schema as never, sql }) as never));
    payments = createPayment({ adapter: buildCreemAdapter({ apiKey: "creem_key", testMode: "true", webhookSecret: SECRET }), authorize: () => true, store });
    calls = [];
    failTierWrite = false;
    await openCheckout();
});

afterEach(() => {
    vi.unstubAllGlobals();
    connection.close();
});

describe("processCreemWebhook", () => {
    it("writes the tier and the customer once for an event delivered once", async () => {
        expect.assertions(3);

        await expect(run()).resolves.toMatchObject({ applied: true, status: 200 });
        expect(callsTo(internal.auth.billing.applyCreemSubscription)).toHaveLength(1);
        expect(callsTo(internal.billing.customers.seedCustomer)).toStrictEqual([
            { args: { customerId: "cus_1", referenceId: "u1" }, ref: internal.billing.customers.seedCustomer },
        ]);
    });

    it("writes the tier on a redelivery after its first tier write failed, although the package counts the event as done", async () => {
        expect.assertions(4);

        failTierWrite = true;

        await expect(run()).rejects.toThrow("the tier write failed");

        failTierWrite = false;

        await expect(run()).resolves.toMatchObject({ applied: false, status: 200 });
        expect(callsTo(internal.auth.billing.applyCreemSubscription)).toHaveLength(2);
        expect(callsTo(internal.billing.customers.seedCustomer)).toHaveLength(1);
    });

    it("writes nothing and answers 503 while another delivery holds the event's claim", async () => {
        expect.assertions(4);

        await store.claimWebhookEvent("creem", "evt_paid", "subscription.paid", Date.now());

        await expect(run()).resolves.toStrictEqual({ applied: false, status: 503 });
        expect(calls).toStrictEqual([]);
        expect(webhookResponse({ applied: false, status: 503 }).status).toBe(503);
        await expect(store.getSubscription("creem", "sub_1")).resolves.toBeUndefined();
    });
});
