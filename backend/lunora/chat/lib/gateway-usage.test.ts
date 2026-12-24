import type { HttpActionCtx } from "lunorash/server";
import { describe, expect, it, vi } from "vitest";

import { gatewayUsageReportHttpAction, MAX_USAGE_REPORT_BODY_BYTES } from "./gateway-usage";

const signed = { valid: true };

vi.mock("../../lib/sign-request", async (importOriginal) => {
    return { ...(await importOriginal()), verifySignedRequest: async () => signed.valid };
});

const calls: { options: { shardKey: string }; reference: unknown }[] = [];

vi.mock("../../lib/cross-shard", () => {
    return {
        callOnShard: vi.fn(async (reference: unknown, _args: unknown, options: { shardKey: string }) => {
            calls.push({ options, reference });
        }),
    };
});

vi.mock("../../_generated/internal", () => {
    return { internal: { auth: { billing: { deductCreditsFromGateway: { __lunoraRef: "auth_billing:deductCreditsFromGateway" } } } } };
});

const report = (body: unknown) => new Request("https://backend.test/gateway/usage-report", { body: JSON.stringify(body), method: "POST" });
const context = { forShard: vi.fn() } as unknown as HttpActionCtx;

describe(gatewayUsageReportHttpAction, () => {
    it("deducts on the verified user's shard as the system", async () => {
        calls.length = 0;

        const response = await gatewayUsageReportHttpAction(context, report({ costMicrodollars: 5, modelId: "m", requestId: "r", userId: "user-1" }));

        expect(response.status).toBe(200);
        expect(calls.map((call) => call.options.shardKey)).toStrictEqual(["user-1"]);
        expect(context.forShard).not.toHaveBeenCalled();
    });

    it("accepts the largest report the gateway sends", async () => {
        const id = "\u{1}".repeat(200);
        const response = await gatewayUsageReportHttpAction(
            context,
            report({
                billingMode: "platform",
                byokFeeRate: 0.05,
                completionTokens: Number.MAX_SAFE_INTEGER,
                costMicrodollars: Number.MAX_SAFE_INTEGER,
                modelId: id,
                orgId: id,
                promptTokens: Number.MAX_SAFE_INTEGER,
                requestId: id,
                userId: id,
            }),
        );

        expect(response.status).toBe(200);
    });

    it("answers 413 for a body past the cap, and deducts nothing", async () => {
        calls.length = 0;

        const response = await gatewayUsageReportHttpAction(context, report({ padding: "x".repeat(MAX_USAGE_REPORT_BODY_BYTES) }));

        expect(response.status).toBe(413);
        expect(calls).toStrictEqual([]);
    });

    it("crosses nowhere for an unsigned request or a malformed user id", async () => {
        calls.length = 0;
        signed.valid = false;
        const unsigned = await gatewayUsageReportHttpAction(context, report({ costMicrodollars: 5, requestId: "r", userId: "victim" }));

        signed.valid = true;

        const malformed = await gatewayUsageReportHttpAction(context, report({ costMicrodollars: 5, requestId: "r", userId: { a: 1 } }));

        expect(unsigned.status).toBe(401);
        expect(malformed.status).toBe(400);
        expect(calls).toStrictEqual([]);
    });
});
