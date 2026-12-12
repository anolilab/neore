/**
 * The adapter factory against the installed `creem` SDK: the test-mode switch picks Creem's host, and the
 * adapter's request reaches it in the shape that SDK takes, so an SDK the adapter was not built for fails here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCreemAdapter } from "./creem-adapter";

const canceledSubscription = {
    collection_method: "charge_automatically",
    created_at: "2026-11-01T00:00:00.000Z",
    customer: "cus_1",
    id: "sub_1",
    mode: "test",
    object: "subscription",
    product: "prod_1",
    status: "canceled",
    updated_at: "2026-11-02T00:00:00.000Z",
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe(buildCreemAdapter, () => {
    it.each([
        ["true", "https://test-api.creem.io"],
        [undefined, "https://api.creem.io"],
    ])("cancels a subscription at Creem's host for test mode %s", async (testMode, host) => {
        const requests: Request[] = [];

        vi.stubGlobal("fetch", async (input: Request) => {
            requests.push(input);

            return Response.json(canceledSubscription);
        });

        const adapter = buildCreemAdapter({ apiKey: "creem_key", testMode, webhookSecret: "whsec" });
        const subscription = await adapter.cancelSubscription("sub_1");

        expect(subscription).toMatchObject({ id: "sub_1", provider: "creem", state: "canceled" });
        expect(requests).toHaveLength(1);

        const [request] = requests;

        expect(request?.method).toBe("POST");
        expect(request?.url).toBe(`${host}/v1/subscriptions/sub_1/cancel`);
        expect(request?.headers.get("x-api-key")).toBe("creem_key");
        await expect(request?.json()).resolves.toStrictEqual({ mode: "immediate" });
    });
});
