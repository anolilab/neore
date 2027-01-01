/**
 * `UsageTracker.record` stores the entry's `operation` in `usage_log.operation` (migration 0017), and NULL for a
 * writer that passes none. The provider cache readings tell chat rows apart by it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { d1FromSqlite, migratedDatabase } from "../__tests__/helpers/sqlite-d1.js";
import type { AppEnv } from "../env.js";
import { RequestTelemetry } from "../lib/otel/tracer.js";
import type { UsageLogEntry } from "./tracker.js";
import { UsageTracker } from "./tracker.js";

const entry = (requestId: string, operation?: UsageLogEntry["operation"]): UsageLogEntry => {
    return {
        cachedTokens: 0,
        completionTokens: 0,
        costMicrodollars: 0,
        isStreaming: false,
        latencyMs: 10,
        modelApiId: "model-1",
        modelId: "model-1",
        ...(operation !== undefined && { operation }),
        promptTokens: 100,
        provider: "openai",
        reasoningTokens: 0,
        requestId,
        source: "internal",
        userId: "user-1",
    };
};

describe("UsageTracker.record", () => {
    it("stores the operation, and NULL when the writer passes none", async () => {
        const db = migratedDatabase();
        const tracker = new UsageTracker({ USAGE_DB: d1FromSqlite(db) } as unknown as AppEnv);

        await tracker.record(entry("chat-1", "chat"));
        await tracker.record(entry("embed-1", "embeddings"));
        await tracker.record(entry("music-1"));

        expect(db.prepare("SELECT request_id, operation FROM usage_log ORDER BY request_id").all()).toEqual([
            { operation: "chat", request_id: "chat-1" },
            { operation: "embeddings", request_id: "embed-1" },
            { operation: null, request_id: "music-1" },
        ]);
    });
});

describe("UsageTracker.record telemetry flush", () => {
    const config = { deploymentEnvironment: "test", endpoint: "https://otel.example.com", headers: {}, serviceName: "test-service", serviceVersion: "0.0.1" };

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const tracker = () => new UsageTracker({ USAGE_DB: d1FromSqlite(migratedDatabase()) } as unknown as AppEnv);

    const stubbedFetch = () => {
        const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));

        vi.stubGlobal("fetch", fetchMock);

        return fetchMock;
    };

    const postedPaths = (fetchMock: ReturnType<typeof vi.fn>): string[] =>
        fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname).toSorted((a, b) => a.localeCompare(b));

    it("leaves the export to the root span's owner while the root is open", async () => {
        const fetchMock = stubbedFetch();
        const telemetry = new RequestTelemetry(config);
        const root = telemetry.startSpan("POST /v1/chat/completions");

        await tracker().record(entry("chat-1", "chat"), telemetry);

        expect(fetchMock).not.toHaveBeenCalled();

        telemetry.endSpan(root);
        await telemetry.flush();

        expect(postedPaths(fetchMock)).toEqual(["/v1/metrics", "/v1/traces"]);
    });

    it("still flushes usage recorded after the root span ended, as for a streamed reply", async () => {
        const fetchMock = stubbedFetch();
        const telemetry = new RequestTelemetry(config);
        const root = telemetry.startSpan("POST /v1/chat/completions");

        telemetry.endSpan(root);
        await telemetry.flush();
        fetchMock.mockClear();

        await tracker().record(entry("chat-1", "chat"), telemetry);

        expect(postedPaths(fetchMock)).toEqual(["/v1/metrics", "/v1/traces"]);
    });
});
