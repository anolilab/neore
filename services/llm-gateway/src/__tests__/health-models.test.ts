/** `/health` counts the models the circuit breaker holds back, on a real SQLite database. */
import { describe, expect, it } from "vitest";

import { ProviderHealthService } from "../providers/health.js";
import { scopedEnv } from "./helpers/scoped-token.js";
import { useTrackedAppFetch } from "./helpers/tracked-app-fetch.js";

const NAMES = /provider-|broken/u;

const fetchApp = useTrackedAppFetch();

const health = async (env: never): Promise<Record<string, unknown>> => {
    const response = await fetchApp(new Request("http://localhost/health"), env);

    expect(response.status).toBe(200);

    return await response.json();
};

describe("GET /health", () => {
    it("says how many of the models in use are out, and names none", async () => {
        const { db, env } = scopedEnv();
        const service = new ProviderHealthService(env);

        await service.recordSuccess("provider-a", "works", 100);
        // The second failure opens the breaker.
        await service.recordFailure("provider-a", "broken");
        await service.recordFailure("provider-a", "broken");
        // A call that began before the breaker opened: it changes the status, and the model is still held back.
        await service.recordSuccess("provider-a", "broken", 100);
        // Open once, and its minute is over.
        await service.recordFailure("provider-b", "recovered");
        await service.recordFailure("provider-b", "recovered");
        db.prepare("UPDATE provider_health SET circuit_breaker_until = ? WHERE model_api_id = 'recovered'").run(new Date(Date.now() - 1000).toISOString());
        // Nobody uses this one any more.
        await service.recordSuccess("provider-b", "retired", 100);
        db.prepare("UPDATE provider_health SET updated_at = datetime('now', '-2 hours') WHERE model_api_id = 'retired'").run();

        const body = await health(env);

        expect(body["models"]).toEqual({ open: 1, total: 3 });
        expect(JSON.stringify(body)).not.toMatch(NAMES);
    });

    it("stays healthy and leaves the numbers out when they cannot be read", async () => {
        const { db, env } = scopedEnv();

        db.exec("DROP TABLE provider_health");

        expect(await health(env)).not.toHaveProperty("models");
    });
});
