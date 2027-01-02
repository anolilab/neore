/**
 * The payment store over the engine's own SQLite and our schema, so its unique indexes are real: one customer per `(provider, referenceId)`, and
 * a webhook delivery that claims its event id before it applies. A memory store or a hand-built `ctx.db` would accept what the index refuses.
 */
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { createDatabasePaymentStore, createPayment, lunoraDatabaseToPaymentDatabase, type PaymentStore } from "@lunora/payment";
import { createShardCtxDb, runShardMigrations, type SqlExec } from "@lunora/shard-engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { buildCreemAdapter } from "./creem-adapter";

const SECRET = "whsec_test";
const CLAIM_LEASE_MS = 5 * 60 * 1000;

type Database = ReturnType<typeof createShardCtxDb>;
type Row = Record<string, unknown>;

/** The SQLite engine `node:sqlite` gives, in the shape a Durable Object's `SqlStorage` has. */
const sqlOn = (connection: DatabaseSync): SqlExec => {
    const exec = (query: string, ...parameters: unknown[]) => {
        const rows = connection.prepare(query).all(...(parameters as never[])) as Row[];

        return {
            one() {
                if (rows.length !== 1) {
                    throw new Error(`expected exactly one row, received ${String(rows.length)}`);
                }

                return rows[0];
            },
            [Symbol.iterator]: () => rows[Symbol.iterator](),
            toArray: () => rows,
        };
    };

    return { exec } as unknown as SqlExec;
};

const customerRow = (providerCustomerId: string, referenceId = "u1") => {
    return { createdAt: 1, provider: "creem", providerCustomerId, referenceId };
};

const subscriptionOf = (status = "active") => {
    return {
        collection_method: "charge_automatically",
        created_at: "2026-12-01T00:00:00.000Z",
        current_period_end_date: "2027-01-01T00:00:00.000Z",
        current_period_start_date: "2026-12-01T00:00:00.000Z",
        customer: { email: "a@example.test", id: "cus_1", object: "customer" },
        id: "sub_1",
        metadata: { referenceId: "u1" },
        mode: "test",
        object: "subscription",
        product: { id: "prod_1", object: "product" },
        status,
        updated_at: "2026-12-01T00:00:00.000Z",
    };
};

const paid = (id = "evt_paid") => {
    return { created_at: 1_764_547_200_000, eventType: "subscription.paid", id, object: subscriptionOf() };
};

let connection: DatabaseSync;
let database: Database;
let store: PaymentStore;

const open = () => {
    connection = new DatabaseSync(":memory:");

    const sql = sqlOn(connection);

    runShardMigrations(sql, schema as never);
    database = createShardCtxDb({ schema: schema as never, sql });
    store = createDatabasePaymentStore(lunoraDatabaseToPaymentDatabase(database as never));
};

const facade = (paymentStore: PaymentStore = store) =>
    createPayment({ adapter: buildCreemAdapter({ apiKey: "creem_key", testMode: "true", webhookSecret: SECRET }), authorize: () => true, store: paymentStore });

const deliver = async (payments: ReturnType<typeof facade>, event: object): Promise<{ applied: unknown; reason: unknown; status: number }> => {
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", SECRET).update(body).digest("hex");
    const response = await payments.handleWebhook(new Request("https://internal/webhook", { body, headers: { "creem-signature": signature }, method: "POST" }));
    const payload = (await response.json()) as { applied?: unknown; reason?: unknown };

    return { applied: payload.applied, reason: payload.reason, status: response.status };
};

const rowsOf = async (table: string): Promise<Row[]> => {
    const { page } = await database.findMany(table as never, {} as never);

    return page as Row[];
};

beforeEach(open);

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    connection.close();
});

describe("a customer of the payment store", () => {
    it("is refused a second time for one reference of one provider", async () => {
        expect.assertions(2);

        await database.insert("payment_customers", customerRow("cus_1"));

        // The second row has its own customer id, so only `by_reference` can refuse it.
        await expect(database.insert("payment_customers", customerRow("cus_2"))).rejects.toMatchObject({
            code: "CONFLICT",
            message: 'unique constraint violation on "payment_customers"',
        });
        expect(await rowsOf("payment_customers")).toHaveLength(1);
    });

    it("may exist for two references, and under two providers for one", async () => {
        expect.assertions(1);

        await database.insert("payment_customers", customerRow("cus_1", "u1"));
        await database.insert("payment_customers", customerRow("cus_2", "u2"));
        await database.insert("payment_customers", { ...customerRow("cus_3", "u1"), provider: "stripe" });

        expect(await rowsOf("payment_customers")).toHaveLength(3);
    });

    it.each([
        ["the same customer", ["cus_1", "cus_1"]],
        ["a customer each", ["cus_1", "cus_2"]],
    ])("stays one row when two first purchases of one account run at once and get %s from the provider", async (_label, created) => {
        expect.assertions(4);

        let arrived = 0;
        const { promise: bothArrived, resolve: release } = Promise.withResolvers<void>();

        vi.stubGlobal("fetch", async (input: Request) => {
            if (new URL(input.url).pathname.includes("checkouts")) {
                return Response.json({
                    checkout_url: "https://creem.test/c",
                    id: "ch_1",
                    mode: "test",
                    object: "checkout",
                    product: "prod_1",
                    status: "pending",
                });
            }

            // Both purchases read "no customer" before either one writes it.
            const id = created[arrived] ?? "";

            arrived += 1;

            if (arrived === 2) {
                release();
            }

            await bothArrived;

            return Response.json({
                country: "DE",
                created_at: "2026-12-01T00:00:00.000Z",
                email: "a@example.test",
                id,
                mode: "test",
                object: "customer",
                updated_at: "2026-12-01T00:00:00.000Z",
            });
        });

        const payments = facade();
        const buy = async () =>
            await payments.createCheckout({
                email: "a@example.test",
                mode: "subscription",
                priceId: "prod_1",
                referenceId: "u1",
                successUrl: "https://app.example.test",
            });

        const results = await Promise.allSettled([buy(), buy()]);

        expect(results.map((result) => result.status)).toStrictEqual(["fulfilled", "fulfilled"]);

        const customers = await rowsOf("payment_customers");

        expect(customers).toHaveLength(1);
        expect(created).toContain(customers[0]?.providerCustomerId);
        await expect(store.getCustomerByReference("creem", "u1")).resolves.toMatchObject({ id: customers[0]?.providerCustomerId });
    });
});

describe("a webhook delivery", () => {
    it("has one effect when the same event arrives twice in a row", async () => {
        expect.assertions(4);

        const payments = facade();

        await expect(deliver(payments, paid())).resolves.toMatchObject({ applied: true, status: 200 });
        await expect(deliver(payments, paid())).resolves.toMatchObject({ applied: false, reason: "duplicate", status: 200 });

        const subscriptions = await rowsOf("payment_subscriptions");

        expect(subscriptions).toHaveLength(1);
        expect(subscriptions[0]).toMatchObject({ appliedEventIds: ["evt_paid"], revision: 1 });
    });

    it("has one effect when the same event arrives twice at the same time", async () => {
        expect.assertions(4);

        const payments = facade();
        const outcomes = await Promise.all([deliver(payments, paid()), deliver(payments, paid())]);

        // The second delivery either finds the first one done (a duplicate) or still running (asked to come back later).
        expect(outcomes.filter((outcome) => outcome.applied === true)).toHaveLength(1);
        expect(
            outcomes.filter((outcome) => outcome.applied === false).every((outcome) => outcome.reason === "duplicate" || outcome.reason === "processing"),
        ).toBe(true);

        const subscriptions = await rowsOf("payment_subscriptions");

        expect(subscriptions).toHaveLength(1);
        expect(subscriptions[0]).toMatchObject({ revision: 1 });
    });

    it("is taken again after its apply failed halfway, and then counts once", async () => {
        expect.assertions(5);

        const payments = facade({
            ...store,
            upsertSubscription: async () => {
                throw new Error("the store lost the write");
            },
        });

        // The error reaches the caller, which answers the provider with a failure so that it redelivers.
        await expect(deliver(payments, paid())).rejects.toThrow("the store lost the write");
        expect(await rowsOf("payment_subscriptions")).toHaveLength(0);

        // The provider redelivers; the claim was given back, so the event is applied now.
        await expect(deliver(facade(), paid())).resolves.toMatchObject({ applied: true, status: 200 });
        await expect(deliver(facade(), paid())).resolves.toMatchObject({ applied: false, reason: "duplicate", status: 200 });
        expect(await rowsOf("payment_subscriptions")).toHaveLength(1);
    });

    it("is answered 'later' while another delivery holds its claim, and taken over once the claim's lease has run out", async () => {
        expect.assertions(4);

        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(1_800_000_000_000);

        // A handler that claimed the event and died before it finished.
        await expect(store.claimWebhookEvent("creem", "evt_paid", "subscription.paid", Date.now())).resolves.toMatchObject({ status: "claimed" });

        const payments = facade();

        await expect(deliver(payments, paid())).resolves.toMatchObject({ applied: false, reason: "processing", status: 503 });
        expect(await rowsOf("payment_subscriptions")).toHaveLength(0);

        vi.setSystemTime(1_800_000_000_000 + CLAIM_LEASE_MS + 1);

        await expect(deliver(payments, paid())).resolves.toMatchObject({ applied: true, status: 200 });
    });
});
