import type { ObservabilityEvent } from "lunorash/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { analyticsIdOf } from "../lunora/usage/run-analytics-logic";
import { posthogErrorSink } from "./posthog-sink";

const ENV = { ENVIRONMENT: "production", POSTHOG_API_KEY: "phc_test", POSTHOG_HOST: "https://eu.i.posthog.com/" };

const rpc = (error: ObservabilityEvent["error"]): ObservabilityEvent => {
    return { durationMs: 5, error, functionPath: "chat:send", ok: false };
};

describe(posthogErrorSink, () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("is off without an API key", () => {
        expect(posthogErrorSink({})).toBeUndefined();
    });

    /** What the sink sent, once everything it handed to `waitUntil` has settled. */
    const report = async (events: { env?: object; log?: object[]; rpc?: ObservabilityEvent[] }) => {
        const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null));

        vi.stubGlobal("fetch", fetchMock);

        const sink = posthogErrorSink({ ...ENV, ...events.env });
        const pending: Promise<unknown>[] = [];
        const context = {
            waitUntil: (promise: Promise<unknown>) => {
                pending.push(promise);
            },
        };

        const { log = [], rpc: failures = [] } = events;

        for (const event of failures) {
            sink?.onRpc?.(event, context);
        }

        for (const event of log) {
            sink?.onLog?.(event as never, context);
        }

        // A log line's own capture is handed over while its report settles.
        for (const element of pending) {
            await element;
        }

        return fetchMock.mock.calls.map(([url, init]) => {
            return {
                body: JSON.parse(String(init.body)) as {
                    distinct_id: string;
                    event: string;
                    properties: Record<string, unknown> & { $exception_list: { stacktrace: { frames: unknown[] }; type: string; value: string }[] };
                },
                raw: String(init.body),
                url,
            };
        });
    };

    /** D1 holding the policies of the person's organizations. */
    const database = (documents: string[]) => {
        return {
            prepare: () => {
                return {
                    bind: () => {
                        return {
                            all: async () => {
                                return {
                                    results: documents.map((document) => {
                                        return { document };
                                    }),
                                };
                            },
                        };
                    },
                };
            },
        };
    };

    const LOGGED = {
        args: [],
        error: { message: "could not save Anna's notes", name: "TypeError", stack: "TypeError: broke\n    at run (chat.ts:1:2)" },
        functionPath: "chat:send",
        level: "error",
        message: "broke",
        shardKey: "account-1",
        ts: 0,
        userId: "account-1",
    };

    it("reports a 5xx RPC and a logged error, and ignores a 4xx and a log line without one", async () => {
        const sent = await report({
            env: { DB: database([]) },
            log: [{ args: [], functionPath: "chat:send", level: "info", message: "fine", ts: 0 }, LOGGED],
            rpc: [rpc({ code: "BAD_REQUEST", message: "nope", status: 400 }), rpc({ code: "INTERNAL", message: "boom", status: 500 })],
        });

        expect(sent).toHaveLength(2);
        expect(sent[0]?.url).toBe("https://eu.i.posthog.com/i/v0/e/");
        expect(sent[0]?.body.event).toBe("$exception");
        expect(sent[0]?.body.properties.$exception_list[0]).toMatchObject({ type: "INTERNAL", value: "boom" });
    });

    it("names the person by the hash that account deletion erases, never by their id or shard", async () => {
        const [sent] = await report({ env: { DB: database(['{"schemaVersion":1}']) }, log: [LOGGED] });

        expect(sent?.body.distinct_id).toBe(await analyticsIdOf("account-1"));
        // Account deletion finds the events through the person, so they must have one.
        expect(sent?.body.properties).not.toHaveProperty("$process_person_profile");
        expect(sent?.raw).not.toContain("account-1");
    });

    it("leaves the message out of a failed RPC on the shard of a person whose organization has telemetry off, and only there", async () => {
        const failed = (shardKey: string | undefined) => {
            return { ...rpc({ code: "INTERNAL", message: "could not save Anna's notes", status: 500 }), shardKey };
        };
        const off = { DB: database(['{"schemaVersion":1,"telemetry":"off"}']) };
        const [quiet] = await report({ env: off, rpc: [failed("account-1")] });
        const [root] = await report({ env: off, rpc: [failed("__root__")] });
        const [open] = await report({ env: { DB: database([]) }, rpc: [failed("account-1")] });

        expect(quiet?.raw).not.toContain("Anna");
        expect(quiet?.raw).not.toContain("account-1");
        expect(quiet?.body.properties.$exception_list[0]).toMatchObject({ type: "INTERNAL" });
        expect(root?.raw).toContain("Anna");
        expect(open?.raw).toContain("Anna");
        expect(open?.raw).not.toContain("account-1");
    });

    it.each([
        ["has telemetry off", database(['{"schemaVersion":1}', '{"schemaVersion":1,"telemetry":"off"}'])],
        ["has a policy that cannot be read", database(["{}"])],
        ["could not be looked up", undefined],
    ])("says nothing of a person whose organization %s, and still says what broke", async (_name, DB) => {
        const [sent] = await report({ env: { DB }, log: [LOGGED] });

        expect(sent?.body.distinct_id).toBe("neore-backend");
        expect(sent?.body.properties["$process_person_profile"]).toBe(false);
        expect(sent?.raw).not.toContain("Anna");
        expect(sent?.raw).not.toContain("account-1");
        expect(sent?.body.properties.$exception_list[0]).toMatchObject({ type: "TypeError" });
        expect(sent?.body.properties.$exception_list[0]?.stacktrace.frames).toHaveLength(1);
    });
});
