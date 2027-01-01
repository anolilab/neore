/** `GET /v1/usage` with the caller's own ranges, on a real SQLite database. */
import { describe, expect, it } from "vitest";

import { bindingEnv } from "./helpers/internal.js";
import { scopedEnv } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

const SECOND = 1000;
const START = Date.UTC(2026, 11, 28, 15);

const read = useTrackedAppFetch();

const usage = async (ranges?: string): Promise<Response> => {
    const { db, env } = scopedEnv();

    db.prepare(
        "INSERT INTO usage_log (id, request_id, user_id, model_id, provider, model_api_id, prompt_tokens, completion_tokens, cost_microdollars, latency_ms, created_at) VALUES ('1', 'r', 'u', 'm', 'p', 'm', 10, 5, 7, 1, '2026-12-28 15:00:00')",
    ).run();

    return await read(new Request(`https://gateway/v1/usage?userId=u${ranges === undefined ? "" : `&ranges=${encodeURIComponent(ranges)}`}`), bindingEnv(env));
};

describe("GET /v1/usage with ranges", () => {
    it("sums each range under its name", async () => {
        const response = await usage(`2026-12-28:${String(START - SECOND)}:${String(START)},2026-12-29:${String(START)}:${String(START + SECOND)}`);

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            byDayModel: [{ costMicrodollars: 7, date: "2026-12-29", modelId: "m" }],
            totalCostMicrodollars: 7,
        });
    });

    it.each(["", "a:1", "a:1:b", "a:-1:2", "a:1:99999999999999", `${"a:1:2,".repeat(91)}a:1:2`])("refuses %j", async (ranges) => {
        const response = await usage(ranges);

        expect(response.status).toBe(400);
    });
});
