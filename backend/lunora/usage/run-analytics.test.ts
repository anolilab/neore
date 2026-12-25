/**
 * Run analytics are sent for a person who opted in and for nobody else: no choice, a withdrawn or an expired one, an organization with
 * telemetry off and an account being deleted all send nothing. What is sent names neither the account nor anything the person wrote.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setMeasurementConsent } from "../gdpr/consent";
import schema from "../schema";
import { mayMeasure, reportRunEnd, sendRunEvents } from "./run-analytics";
import type { EndedRun } from "./run-analytics-logic";
import { addCounts, analyticsIdOf, countsOfRows, eventsOfRun } from "./run-analytics-logic";

const session = vi.hoisted(() => {
    return { impersonatedBy: null as string | null };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, isAdmin: false, userId: context.auth.userId, ...session } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const USER = "user-a";
/** What names the person or their own endpoint. */
const PRIVATE = /user-a|anna/u;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN: EndedRun = { effort: 50, feature: "task", model: "private-endpoint/anna", organizationId: null, outcome: "completed", tokens: 12 };

interface Sent {
    batch: { distinct_id: string; event: string; properties: Record<string, unknown>; uuid: string }[];
}

let harness: ReturnType<typeof lunoraTest>;
let now: number;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(async (ctx: any) => await work(ctx))) as T;

const choose = async (granted: boolean, decidedAt: number): Promise<void> => {
    await harness.withIdentity({ userId: USER } as never).mutation(setMeasurementConsent as never, { decidedAt, granted } as never);
};

/** What the job sends for `ended`, asking the real consent and policy rows. */
const sent = async (ended: EndedRun = RUN, status = 200): Promise<Sent[]> => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status }));

    vi.stubGlobal("fetch", fetchMock);

    const ctx = {
        runQuery: async (_reference: unknown, args: unknown) => await harness.action(async (action: any) => await action.runQuery(mayMeasure, args)),
    };
    const args = { at: now, eventIds: { feature_used: "id-2", run_completed: "id-1" }, run: ended, userId: USER };

    await (sendRunEvents as unknown as { handler: (ctx: unknown, args: unknown) => Promise<null> }).handler(ctx, args);

    return fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)) as Sent);
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
    now = Date.now();
    session.impersonatedBy = null;
    vi.stubEnv("POSTHOG_API_KEY", "phc_test");
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
});

describe("sendRunEvents", () => {
    it("sends nothing for a person who never chose, and nothing without a key", async () => {
        expect(await sent()).toEqual([]);

        await choose(true, now - 1000);
        vi.stubEnv("POSTHOG_API_KEY", "");

        expect(await sent()).toEqual([]);
    });

    it("sends the run under the hashed id once the person opted in, and nothing once they opt out, even of a run already queued", async () => {
        await choose(true, now - 2000);

        const [request] = await sent();

        expect(request?.batch.map(({ distinct_id, event, uuid }) => [distinct_id, event, uuid])).toEqual([
            [await analyticsIdOf(USER), "run_completed", "id-1"],
            [await analyticsIdOf(USER), "feature_used", "id-2"],
        ]);
        expect(JSON.stringify(request)).not.toMatch(PRIVATE);

        await choose(false, now - 1000);

        expect(await sent()).toEqual([]);
    });

    it("keeps the newest choice, whichever device's arrives last", async () => {
        await choose(false, now - 2000);
        await choose(true, now - 3000);

        expect(await sent()).toEqual([]);

        await choose(true, now - 1000);

        expect(await sent()).toHaveLength(1);
    });

    it("stops with a choice a year old, when the browser asks again too", async () => {
        await choose(true, now - 366 * DAY_MS);

        expect(await sent()).toEqual([]);

        await choose(true, now - 364 * DAY_MS);

        expect(await sent()).toHaveLength(1);
    });

    it("takes no consent from an admin acting as the account", async () => {
        session.impersonatedBy = "admin";

        await expect(choose(true, now)).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(await sent()).toEqual([]);
    });

    it("sends nothing of an account whose deletion has begun", async () => {
        await choose(true, now - 1000);
        await run(async (ctx) => await ctx.db.insert("gdprRequests", { requestedAt: now, requestType: "deletion", status: "processing", userId: USER }));

        expect(await sent()).toEqual([]);
    });

    it("sends nothing from an organization's space with telemetry off, or with a policy that cannot be read", async () => {
        await choose(true, now - 1000);
        await run(async (ctx) => {
            const row = { revision: 1, schemaVersion: 1, updatedAt: 0 };

            await ctx.db.insert("organizationPolicies", { ...row, document: '{"schemaVersion":1,"telemetry":"off"}', organizationId: "off" });
            await ctx.db.insert("organizationPolicies", { ...row, document: "{}", organizationId: "broken" });
            await ctx.db.insert("organizationPolicies", { ...row, document: '{"schemaVersion":1}', organizationId: "silent" });
        });

        expect(await sent({ ...RUN, organizationId: "off" })).toEqual([]);
        expect(await sent({ ...RUN, organizationId: "broken" })).toEqual([]);
        expect(await sent({ ...RUN, organizationId: "silent" })).toHaveLength(1);

        // The Daily Brief sums up the day in every space, so one organization's switch covers it.
        const join = async (organizationId: string) =>
            await run(async (ctx) => await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: USER }));

        await join("silent");

        expect(await sent({ ...RUN, feature: "daily_brief" })).toHaveLength(1);

        await join("off");

        expect(await sent({ ...RUN, feature: "daily_brief" })).toEqual([]);
    });

    it("does not fail when the events are refused, and does not try again", async () => {
        await choose(true, now - 1000);

        expect(await sent(RUN, 503)).toHaveLength(1);
    });
});

describe("reportRunEnd", () => {
    it("never fails the run it reports, and queues nothing without a key", async () => {
        const runAfter = vi.fn(async () => {
            throw new Error("scheduler unavailable");
        });

        expect(() => {
            reportRunEnd({ runAfter }, USER, RUN);
        }).not.toThrow();
        await vi.waitFor(() => {
            expect(runAfter).toHaveBeenCalledOnce();
        });

        vi.stubEnv("POSTHOG_API_KEY", "");
        runAfter.mockClear();
        reportRunEnd({ runAfter }, USER, RUN);

        expect(runAfter).not.toHaveBeenCalled();
    });
});

describe("what a run counts", () => {
    it("adds up every row it saved and what it had used before a pause", () => {
        const rows = [
            { message: { role: "user" }, order: 1, usage: { totalTokens: 100 } },
            { message: { role: "assistant" }, order: 1, usage: { totalTokens: 3 } },
            // A steered run goes on in another order: it is still one run.
            { message: { role: "assistant" }, order: 2, usage: { reasoningTokens: 2, totalTokens: 4 } },
        ];

        expect(countsOfRows(rows, { tokens: 10 })).toEqual({ reasoningTokens: 2, tokens: 17 });
        expect(countsOfRows([])).toEqual({ tokens: 0 });
        expect(addCounts({ tokens: 1 }, { tokens: 2 })).toEqual({ tokens: 3 });
    });
});

describe("eventsOfRun", () => {
    it("counts a feature only where no browser could, and names only models of the catalogue", () => {
        const known = (model: string): boolean => model === "listed";

        expect(eventsOfRun({ ...RUN, feature: "chat", model: "listed" }, known)).toEqual([
            { event: "run_completed", properties: { effort: 50, feature: "chat", model: "listed", outcome: "completed", tokens: 12 } },
        ]);
        expect(eventsOfRun(RUN, known)[0]?.properties["model"]).toBe("custom");
    });
});
