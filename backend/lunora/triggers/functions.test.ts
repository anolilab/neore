/**
 * `updateTriggerStats` after a failure and then a success: the success must
 * CLEAR `lastError`. It used to patch `lastError: undefined`, which the runtime
 * refuses, so every successful run after a failed one threw in its bookkeeping.
 *
 * And a schedule is checked when it is saved: `getNextCronTime` reads garbage as
 * a wildcard, so an unchecked expression fires every minute.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { CONNECTOR_CATALOG } from "../connectors/seed";
import schema from "../schema";
import { CLAIM_PREFIX_BATCH, purgeClaimsWithPrefix, TRIGGER_DELIVERY_CLAIM_TTL_MS, TRIGGER_DELIVERY_SCOPE } from "../lib/claim-once";
import {
    assertBotRoutineOptions,
    createExecution,
    createTrigger,
    deleteTrigger,
    getTriggerExecutions,
    getTriggers,
    pruneExpiredRunPrompts,
    purgeTriggerExecutions,
    releaseQuietWindow,
    RUN_PROMPT_RETENTION_MS,
    reserveQuietWindow,
    setTriggerEnabled,
    testRunTrigger,
    TRIGGER_RUN_BATCH,
    updateExecution,
    updateTrigger,
    updateTriggerStats,
} from "./functions";
import { MAX_AGENT_AUTOMATIONS } from "../chat/lib/follow-up-input";
import { collectTriggerRunsForExport, collectTriggersForExport } from "./gdpr";
import { collectAllTriggers } from "./export-pages";
import { MAX_ACTIVE_EVENT_WATCHERS } from "./event-sources/types";
import { compileWebhookPreset } from "./presets";
import { patchRow } from "../lib/patch";
import { applyRateLimit } from "../lib/rate-limiter-mutations";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { eventCheckContextFor } from "./events";
import type { PrecheckPorts } from "./precheck";
import {
    advancePrecheck,
    claimPrecheck,
    PRECHECK_MODEL_LIMIT,
    PRECHECK_UNREADABLE_SLOTS,
    precheckRun,
    recordPrecheckReadability,
    recordPrecheckSettleFailure,
    reviewPrecheckInput,
    SETTLE_LOST_REASON,
    settlePrecheck,
    sourceKey,
    UNREADABLE_SOURCE_REASON,
} from "./precheck";
import { findNextCronTime } from "./schedule";
import { longestWebhookPrompt, MAX_PAYLOAD_LENGTH, MAX_RENDERED_PROMPT_LENGTH } from "./webhook-template";
import { signedIn } from "../../test/signed-in";

// `user` is a `.global()` (D1) table the in-memory harness cannot write, so the
// session is read straight off the harness identity.
const { registry, sessionFrom } = vi.hoisted(() => {
    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

// `testRunTrigger` reads the trigger through `ctx.runQuery(internal.…)`.
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "triggers_functions", await import("./functions"));
    registerModule(registry, "chat_custom_providers", await import("../chat/custom-providers"));
    registerModule(registry, "bots_functions", await import("../bots/functions"));
    registerModule(registry, "agent_sharing", await import("../agent/sharing"));
    registerModule(registry, "triggers_events", await import("./events"));
    registerModule(registry, "chat_pause_scope", await import("../chat/pause-scope"));
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

// Wraps the real scheduler call so a test can read the retry policy a job was scheduled with.
vi.mock("../lib/shard-scheduler", async (importOriginal) => {
    const real = await importOriginal<typeof import("../lib/shard-scheduler")>();

    return { ...real, runAfterWithRetry: vi.fn(real.runAfterWithRetry) };
});

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const record = async (args: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.runMutation(updateTriggerStats, args));
};

const readTrigger = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("triggers", id as never));

/** A disabled weekly schedule owned by user-a; `insert` drops `undefined` keys, so an override can remove a default. */
const insertTrigger = async (overrides: Record<string, unknown> = {}): Promise<string> =>
    (await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("triggers", {
                createdAt: 1,
                cronExpression: "0 9 * * 1",
                enabled: false,
                model: "m",
                name: "Daily",
                triggerCount: 0,
                type: "schedule",
                updatedAt: 1,
                userId: "user-a",
                ...overrides,
            }),
    )) as string;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("updateTriggerStats", () => {
    it("records a failure, then clears it on the next success", async () => {
        const triggerId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    cronExpression: "0 9 * * *",
                    enabled: true,
                    model: "m",
                    name: "Daily",
                    triggerCount: 0,
                    type: "schedule",
                    updatedAt: 1,
                    userId: "user-a",
                }),
        );

        await record({ error: "boom", lastTriggeredAt: 10, triggerId });

        const failed = await readTrigger(triggerId);

        expect(failed).toMatchObject({ lastError: "boom", lastTriggeredAt: 10, triggerCount: 1 });

        await record({ lastTriggeredAt: 20, nextTriggerAt: 99, triggerId });

        const recovered = await readTrigger(triggerId);

        expect(recovered).toMatchObject({ cronExpression: "0 9 * * *", lastTriggeredAt: 20, name: "Daily", nextTriggerAt: 99, triggerCount: 2 });
        // Removed, not nulled: a `null` would fail `getTriggers`' output validator.
        expect("lastError" in recovered).toBe(false);
        expect(recovered._id).toBe(triggerId);
    });
});

describe("updateTriggerStats window", () => {
    it("keeps the newer lastTriggeredAt when an earlier-started run finishes last", async () => {
        const triggerId = await insertTrigger({ lastTriggeredAt: 100 });

        await record({ lastTriggeredAt: 300, triggerId });
        await record({ lastTriggeredAt: 200, triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 300, triggerCount: 2 });

        await record({ lastTriggeredAt: 400, triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 400 });
    });

    it("records the error and the count without moving lastTriggeredAt when none is given", async () => {
        const triggerId = await insertTrigger({ lastTriggeredAt: 100 });

        await record({ error: "boom", triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastError: "boom", lastTriggeredAt: 100, triggerCount: 1 });
    });

    it("sets lastTriggeredAt on a trigger that never had one", async () => {
        const triggerId = await insertTrigger();

        await record({ lastTriggeredAt: 50, triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 50 });
    });
});

describe("the quiet window reservation", () => {
    const reserve = async (args: Record<string, unknown>): Promise<boolean> =>
        await harness.run(async (ctx: any) => await ctx.runMutation(reserveQuietWindow, args));
    const release = async (args: Record<string, unknown>): Promise<void> => {
        await harness.run(async (ctx: any) => await ctx.runMutation(releaseQuietWindow, args));
    };

    it("lets only one of two runs that read the same window take it", async () => {
        const triggerId = await insertTrigger({ lastTriggeredAt: 100 });

        expect(await reserve({ expected: 100, triggerId, windowStart: 200 })).toBe(true);
        expect(await reserve({ expected: 100, triggerId, windowStart: 210 })).toBe(false);
        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 200 });
    });

    it("takes the window of a routine that never ran, and gives it back to unset", async () => {
        const triggerId = await insertTrigger();

        expect(await reserve({ triggerId, windowStart: 200 })).toBe(true);
        expect(await reserve({ triggerId, windowStart: 210 })).toBe(false);

        await release({ triggerId });

        const stored = await readTrigger(triggerId);

        expect(stored.lastTriggeredAt).toBeUndefined();
        expect(await reserve({ triggerId, windowStart: 220 })).toBe(true);
    });

    it("moves the window back for a run that fails after a later run took the window on", async () => {
        const triggerId = await insertTrigger({ lastTriggeredAt: 100 });

        await reserve({ expected: 100, triggerId, windowStart: 200 });
        await reserve({ expected: 200, triggerId, windowStart: 300 });
        await release({ expected: 100, triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 100 });
    });

    it("never moves the window forward, so a repeated or late give-back is harmless", async () => {
        const triggerId = await insertTrigger({ lastTriggeredAt: 100 });

        await reserve({ expected: 100, triggerId, windowStart: 200 });
        await release({ expected: 100, triggerId });
        await release({ expected: 150, triggerId });
        await release({ expected: 100, triggerId });

        expect(await readTrigger(triggerId)).toMatchObject({ lastTriggeredAt: 100 });
    });
});

describe("trigger schedules", () => {
    const as = () => signedIn(harness, "user-a");
    const schedule = (cronExpression?: string) => {
        return { cronExpression, model: "m", name: "Daily", type: "schedule" };
    };

    it("stores the input and system prompt without hidden characters, and refuses ones that were only those", async () => {
        const created = (await as().mutation(
            createTrigger as never,
            { ...schedule("0 9 * * 1"), inputTemplate: "Check\u{E0069}\u{E0067} the news\u{202E}", systemPrompt: "Be brief\u{E0041}" } as never,
        )) as { triggerId: string };
        const row = await harness.run(async (ctx: any) => await ctx.db.get("triggers", created.triggerId));

        expect(row).toMatchObject({ inputTemplate: "Check the news", systemPrompt: "Be brief" });
        await expect(as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), inputTemplate: "\u{E0069}\u{E0067}" } as never)).rejects.toThrow(
            "empty after removing hidden characters",
        );
    });

    const asKey = () => harness.withIdentity({ apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId: "user-a" } as never);

    it("records that a key made a routine, or edited one the person made", async () => {
        const byKey = (await asKey().mutation(createTrigger as never, schedule("0 9 * * 1") as never)) as { triggerId: string };
        const own = (await as().mutation(createTrigger as never, schedule("0 9 * * 1") as never)) as { triggerId: string };

        await expect(readTrigger(byKey.triggerId)).resolves.toMatchObject({ byKey: true });
        await expect(readTrigger(own.triggerId)).resolves.not.toHaveProperty("byKey");

        await asKey().mutation(updateTrigger as never, { name: "Renamed", triggerId: own.triggerId } as never);
        await expect(readTrigger(own.triggerId)).resolves.toMatchObject({ byKey: true });

        // The person's own edit keeps it: the key's words may still be there.
        await as().mutation(updateTrigger as never, { name: "Daily", triggerId: own.triggerId } as never);
        await expect(readTrigger(own.triggerId)).resolves.toMatchObject({ byKey: true });
    });

    it("refuses a custom model without a runnable endpoint", async () => {
        await expect(as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), model: "custom:gone/model" } as never)).rejects.toThrow(
            "custom endpoint is missing",
        );
        await expect(as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), model: "m" } as never)).resolves.toHaveProperty("triggerId");
    });

    it("refuses a bot whose model is a custom endpoint that is not runnable", async () => {
        const botId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("bots", {
                    computerEnabled: false,
                    createdAt: 1,
                    instructions: "i",
                    model: "custom:gone/model",
                    name: "Bot",
                    updatedAt: 1,
                    userId: "user-a",
                }),
        );

        await expect(as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), botId } as never)).rejects.toThrow("custom endpoint is missing");
    });

    it("refuses an expression the parser would read as a wildcard, on create and on update", async () => {
        for (const garbage of ["every day", "0 9 * *", "60 * * * *", "1-5/2 * * * *"]) {
            await expect(as().mutation(createTrigger as never, schedule(garbage) as never), garbage).rejects.toThrow("5-field cron expression");
        }

        await expect(as().mutation(createTrigger as never, schedule() as never)).rejects.toThrow("5-field cron expression");

        const { triggerId } = (await as().mutation(createTrigger as never, schedule("0 9 * * 1") as never)) as { triggerId: string };

        await expect(as().mutation(updateTrigger as never, { cronExpression: "nope", triggerId } as never)).rejects.toThrow("5-field cron expression");
        const trigger = await readTrigger(triggerId);

        expect(trigger.cronExpression).toBe("0 9 * * 1");
    });

    it("clears a stored input template when an update sets it to empty, and keeps it when an update leaves it out", async () => {
        const hook = { inputTemplate: "Old {{body.x}}", model: "m", name: "Hook", type: "webhook" };
        const { triggerId } = (await as().mutation(createTrigger as never, hook as never)) as { triggerId: string };

        await as().mutation(updateTrigger as never, { name: "Hook", triggerId } as never);
        const kept = await readTrigger(triggerId);

        expect(kept.inputTemplate).toBe("Old {{body.x}}");

        await as().mutation(updateTrigger as never, { inputTemplate: "", triggerId } as never);
        const cleared = await readTrigger(triggerId);

        expect(cleared.inputTemplate).toBeUndefined();
    });

    it("refuses a webhook template that can render one character over the limit, on create and on update", async () => {
        const fits = "x".repeat(MAX_RENDERED_PROMPT_LENGTH - longestWebhookPrompt(""));
        const over = `${fits}x`;
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await expect(as().mutation(createTrigger as never, { inputTemplate: over, model: "m", name: "Hook", type: "webhook" } as never)).rejects.toThrow(
            "over the limit",
        );
        await expect(as().mutation(updateTrigger as never, { inputTemplate: over, triggerId } as never)).rejects.toThrow("over the limit");
        await expect(as().mutation(updateTrigger as never, { inputTemplate: "{{pay\u{200B}load}}".repeat(2), triggerId } as never)).rejects.toThrow(
            "over the limit",
        );
        await as().mutation(updateTrigger as never, { inputTemplate: fits, triggerId } as never);
    });

    it("lets an edit to another field through when the stored template is over the limit", async () => {
        const over = "x".repeat(MAX_RENDERED_PROMPT_LENGTH);
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        // Saved before the fit check existed.
        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId as never, { inputTemplate: over }));

        await as().mutation(updateTrigger as never, { inputTemplate: over, name: "Renamed", triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ inputTemplate: over, name: "Renamed" });
        await expect(as().mutation(updateTrigger as never, { inputTemplate: `${over}y`, triggerId } as never)).rejects.toThrow("over the limit");
    });

    it("refuses an unknown time zone on create and on update, storing nothing", async () => {
        await expect(as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), timezone: "Europe/Berln" } as never)).rejects.toThrow(
            "Unknown time zone",
        );

        const { triggerId } = (await as().mutation(createTrigger as never, schedule("0 9 * * 1") as never)) as { triggerId: string };

        await expect(as().mutation(updateTrigger as never, { timezone: "Europe/Berln", triggerId } as never)).rejects.toThrow("Unknown time zone");

        const trigger = await readTrigger(triggerId);

        expect(trigger.timezone).toBeUndefined();
    });

    it("stores a valid time zone trimmed", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), timezone: "  Europe/Berlin " } as never)) as {
            triggerId: string;
        };
        const trigger = await readTrigger(triggerId);

        expect(trigger.timezone).toBe("Europe/Berlin");
    });

    it("accepts an absent or blank zone as UTC", async () => {
        for (const timezone of [undefined, "", "  "]) {
            const { triggerId } = (await as().mutation(createTrigger as never, { ...schedule("0 9 * * 1"), timezone } as never)) as { triggerId: string };
            const trigger = await readTrigger(triggerId);

            expect(trigger.timezone).toBeUndefined();
        }
    });

    it("does not ask a webhook trigger for a schedule", async () => {
        await expect(as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)).resolves.toMatchObject({
            triggerId: expect.any(String),
        });
    });

    it("stores no next run for a webhook trigger, even when it is sent a cron expression", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await as().mutation(updateTrigger as never, { cronExpression: "0 9 * * 1", triggerId } as never);

        const trigger = await readTrigger(triggerId);

        expect(trigger.nextTriggerAt).toBeUndefined();
    });

    it("enabling a schedule whose stored run has passed arms the next future run, not that stale one", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, schedule("0 9 * * 1") as never)) as { triggerId: string };
        const stale = Date.now() - 60_000;

        // Left by a schedule that was edited and then stayed disabled past its time.
        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: stale }));
        await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);

        const trigger = await readTrigger(triggerId);

        expect(trigger.nextTriggerAt).toBeGreaterThan(Date.now());
    });
});
describe("a routine's bot options", () => {
    const options = (patch: Partial<Parameters<typeof assertBotRoutineOptions>[0]>) =>
        assertBotRoutineOptions({ botComputer: false, botId: "bot-a", quietWhenEmpty: false, type: "schedule", ...patch });

    it.each([
        ["botComputer", "use the bot's computer"],
        ["quietWhenEmpty", "be quiet when it has nothing to report"],
    ] as const)("%s needs a bot and a schedule", (flag, ability) => {
        expect(() => options({ botId: undefined, [flag]: true })).toThrow(`Only a routine with a bot can ${ability}`);
        expect(() => options({ [flag]: true, type: "webhook" })).toThrow(`Only a scheduled routine can ${ability}`);
        expect(() => options({ [flag]: true })).not.toThrow();
        expect(() => options({ botId: undefined, [flag]: false, type: "webhook" })).not.toThrow();
    });

    it("are cleared with the bot, so a routine with no bot has neither, whichever flag the same request sets", async () => {
        const triggerId = await insertTrigger({ botComputer: true, botId: "bot-a", quietWhenEmpty: true });
        const identity = harness.withIdentity({ userId: "user-a" } as never);

        await identity.mutation(updateTrigger as never, { botComputer: true, botId: null, quietWhenEmpty: true, triggerId } as never);

        const cleared = await readTrigger(triggerId);

        expect(cleared.botId).toBeUndefined();
        expect(cleared.botComputer).toBeUndefined();
        expect(cleared.quietWhenEmpty).toBeUndefined();
    });

    it.each(["botComputer", "quietWhenEmpty"])("refuses %s on a routine that never had a bot", async (flag) => {
        const triggerId = await insertTrigger();

        await expect(
            harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { [flag]: true, triggerId } as never),
        ).rejects.toThrow("Only a routine with a bot");
    });
});

describe("a routine's quiet flag", () => {
    it("refuses the flag on an existing webhook routine, and accepts it on a schedule", async () => {
        const webhookId = await insertTrigger({ botId: "bot-a", cronExpression: undefined, name: "Hook", type: "webhook" });
        const scheduleId = await insertTrigger({ botId: "bot-a" });
        const identity = harness.withIdentity({ userId: "user-a" } as never);

        await expect(identity.mutation(updateTrigger as never, { quietWhenEmpty: true, triggerId: webhookId } as never)).rejects.toThrow(
            "Only a scheduled routine",
        );
        const hook = await readTrigger(webhookId);

        expect(hook.quietWhenEmpty).toBeUndefined();

        await identity.mutation(updateTrigger as never, { quietWhenEmpty: true, triggerId: scheduleId } as never);

        const daily = await readTrigger(scheduleId);

        expect(daily.quietWhenEmpty).toBe(true);
    });

    it("clears a flag a webhook routine still stores when the update sends false", async () => {
        const triggerId = await insertTrigger({
            botComputer: true,
            botId: "bot-a",
            cronExpression: undefined,
            name: "Hook",
            quietWhenEmpty: true,
            type: "webhook",
        });
        const identity = harness.withIdentity({ userId: "user-a" } as never);

        await identity.mutation(updateTrigger as never, { botComputer: false, name: "Hook 2", quietWhenEmpty: false, triggerId } as never);

        const hook = await readTrigger(triggerId);

        expect(hook.name).toBe("Hook 2");
        expect(hook.quietWhenEmpty).toBeUndefined();
        expect(hook.botComputer).toBeUndefined();
    });

    it("lets a webhook routine that still stores the flag be renamed without mentioning it, and drops the flag", async () => {
        const triggerId = await insertTrigger({ botId: "bot-a", cronExpression: undefined, name: "Hook", quietWhenEmpty: true, type: "webhook" });
        const identity = harness.withIdentity({ userId: "user-a" } as never);

        await identity.mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);

        const hook = await readTrigger(triggerId);

        expect(hook.name).toBe("Renamed");
        expect(hook.quietWhenEmpty).toBeUndefined();
    });

    it("still refuses a request to turn the flag on for a webhook routine that stores it", async () => {
        const triggerId = await insertTrigger({ botId: "bot-a", cronExpression: undefined, name: "Hook", quietWhenEmpty: true, type: "webhook" });

        await expect(
            harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { quietWhenEmpty: true, triggerId } as never),
        ).rejects.toThrow("Only a scheduled routine");
    });

    it("is refused on create without a bot", async () => {
        await expect(
            harness
                .withIdentity({ userId: "user-a" } as never)
                .mutation(createTrigger as never, { cronExpression: "0 9 * * 1", model: "m", name: "Daily", quietWhenEmpty: true, type: "schedule" } as never),
        ).rejects.toThrow("Only a routine with a bot");
    });

    it("is stored only when on", async () => {
        const triggerId = await insertTrigger({ botId: "bot-a", quietWhenEmpty: true });
        const identity = harness.withIdentity({ userId: "user-a" } as never);

        await identity.mutation(updateTrigger as never, { quietWhenEmpty: false, triggerId } as never);

        const off = await readTrigger(triggerId);

        expect(off.quietWhenEmpty).toBeUndefined();

        await identity.mutation(updateTrigger as never, { quietWhenEmpty: true, triggerId } as never);

        const on = await readTrigger(triggerId);

        expect(on.quietWhenEmpty).toBe(true);
    });
});

describe("event triggers", () => {
    const NOW = 1_800_000_000_000;
    const PAGE = { kind: "page", url: "https://example.com/pricing" } as const;
    const as = () => signedIn(harness, "user-a");
    const create = async (eventSource: unknown): Promise<string> => {
        const created = (await as().mutation(createTrigger as never, { eventSource, model: "m", name: "Watch", type: "event" } as never)) as {
            triggerId: string;
        };

        return created.triggerId;
    };

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("answer a request to follow the person's time zone as a refusal of the request, not a server error", async () => {
        await expect(
            as().mutation(createTrigger as never, { model: "m", name: "Hook", timezoneMode: "follow", type: "webhook" } as never),
        ).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Only a scheduled trigger can follow your time zone.",
            status: 400,
        });
    });

    it("are created switched off, with the condition normalised", async () => {
        const triggerId = await create({ ...PAGE, selector: " #price " });

        expect(await readTrigger(triggerId)).toMatchObject({
            enabled: false,
            eventSource: { cooldownMinutes: 60, intervalMinutes: 15, kind: "page", selector: "#price", url: "https://example.com/pricing" },
            type: "event",
        });
    });

    it("refuse an address the server will not fetch", async () => {
        for (const url of ["http://localhost:8788/admin", "http://10.0.0.5/", "http://169.254.169.254/latest/meta-data", "file:///etc/passwd"]) {
            await expect(create({ kind: "page", url })).rejects.toThrow("cannot be watched");
        }
    });

    it("refuse a check more often than every five minutes, a moment in the past and a missing condition", async () => {
        await expect(create({ ...PAGE, intervalMinutes: 2 })).rejects.toThrow("between 5");
        await expect(create({ at: NOW - 1, kind: "time" })).rejects.toThrow("future");
        await expect(as().mutation(createTrigger as never, { model: "m", name: "x", type: "event" } as never)).rejects.toThrow("needs something to watch");
    });

    it("keep the condition to event triggers", async () => {
        await expect(
            as().mutation(createTrigger as never, { cronExpression: "0 9 * * 1", eventSource: PAGE, model: "m", name: "x", type: "schedule" } as never),
        ).rejects.toThrow("Only an event trigger");
    });

    it("refuse a thread the caller cannot read, and accept one they own", async () => {
        await expect(create({ kind: "thread", threadId: "no-such-thread" })).rejects.toThrow("Thread not found");

        const threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }))) as string;

        expect(await readTrigger(await create({ kind: "thread", threadId }))).toMatchObject({ eventSource: { kind: "thread", threadId } });

        const strangers = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-b" }))) as string;

        await expect(create({ kind: "thread", threadId: strangers })).rejects.toThrow("Thread not found");
    });

    it("are armed with a fresh baseline when switched on, and a page is checked at once", async () => {
        const triggerId = await create(PAGE);

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { eventState: { hash: "stale" } }));
        await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ enabled: true, eventState: {}, nextTriggerAt: NOW });
    });

    it("wait for their moment when a time, and refuse one that has passed since", async () => {
        const at = NOW + 60_000;
        const triggerId = await create({ at, kind: "time" });

        await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ nextTriggerAt: at });

        await as().mutation(setTriggerEnabled as never, { enabled: false, triggerId } as never);
        vi.setSystemTime(at + 1);

        await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never)).rejects.toThrow("already passed");
    });

    it("cannot be switched on past the per-user cap", async () => {
        const ids: string[] = [];

        for (let index = 0; index < MAX_ACTIVE_EVENT_WATCHERS + 1; index += 1) {
            ids.push(await create(PAGE));
        }

        for (const triggerId of ids.slice(0, MAX_ACTIVE_EVENT_WATCHERS)) {
            await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);
        }

        await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId: ids.at(-1) } as never)).rejects.toThrow("switched on at a time");
    });

    describe("a reminder the assistant made, switched back on", () => {
        const agentReminder = async (enabled: boolean): Promise<string> =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("triggers", {
                        createdAt: 1,
                        createdBy: "agent",
                        enabled,
                        eventSource: { at: Date.now() + 86_400_000, kind: "time" },
                        model: "m",
                        name: "Reminder",
                        triggerCount: 0,
                        type: "event",
                        updatedAt: 1,
                        userId: "user-a",
                    }),
            );
        const agentTasks = async (count: number): Promise<void> => {
            await harness.run(async (ctx: any) => {
                for (let index = 0; index < count; index += 1) {
                    await ctx.db.insert("tasks", {
                        attemptCount: 0,
                        createdAt: 1,
                        createdBy: "agent",
                        cronExpression: "0 9 * * 1",
                        dependsOn: [],
                        instructions: "x",
                        maxRepairRounds: 1,
                        nextRunAt: Date.now() + 86_400_000,
                        recurring: true,
                        status: "todo",
                        title: `Task ${String(index)}`,
                        updatedAt: 1,
                        userId: "user-a",
                    });
                }
            });
        };
        const switchOn = async (triggerId: string, enabled = true) => await as().mutation(setTriggerEnabled as never, { enabled, triggerId } as never);

        it("is refused at the cap of agent-created follow-ups, which creating one would have refused, and says so", async () => {
            await agentTasks(MAX_AGENT_AUTOMATIONS);

            const triggerId = await agentReminder(false);

            // Worded for the person at their screen, not for the model that set the follow-up up.
            await expect(switchOn(triggerId)).rejects.toThrow(
                "You already have 10 follow-ups the assistant set up that are on or repeating. Delete or switch one off first.",
            );
            expect(((await harness.run(async (ctx: any) => await ctx.db.get("triggers", triggerId))) as { enabled: boolean }).enabled).toBe(false);
        });

        it("is allowed while one place is left, and the cap then holds for the next", async () => {
            await agentTasks(MAX_AGENT_AUTOMATIONS - 1);

            const first = await agentReminder(false);
            const second = await agentReminder(false);

            await expect(switchOn(first)).resolves.toBeUndefined();
            await expect(switchOn(second)).rejects.toThrow(String(MAX_AGENT_AUTOMATIONS));
        });

        it("can always be switched off, and a reminder that is already on can be switched on again without a new place", async () => {
            await agentTasks(MAX_AGENT_AUTOMATIONS);

            const on = await agentReminder(true);

            await expect(switchOn(on)).resolves.toBeUndefined();
            await expect(switchOn(on, false)).resolves.toBeUndefined();
        });

        it("does not count against a watcher the person made themselves", async () => {
            await agentTasks(MAX_AGENT_AUTOMATIONS);

            const own = await create(PAGE);

            await expect(switchOn(own)).resolves.toBeUndefined();
        });
    });

    it("keep their schedule when edited, and start over only when they watch something else", async () => {
        const triggerId = await create(PAGE);

        await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);
        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { eventState: { hash: "baseline" }, nextTriggerAt: NOW + 900_000 }));

        await as().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);
        await as().mutation(updateTrigger as never, { eventSource: { ...PAGE, intervalMinutes: 30 }, triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ eventState: { hash: "baseline" }, name: "Renamed", nextTriggerAt: NOW + 900_000 });

        await as().mutation(updateTrigger as never, { eventSource: { ...PAGE, url: "https://example.com/other" }, triggerId } as never);

        const after = await readTrigger(triggerId);

        expect(after.eventState).toEqual({ armedAt: NOW });
        expect(after.nextTriggerAt).toBe(NOW);
        expect(after.eventSource.url).toBe("https://example.com/other");
    });

    it("can be renamed once their moment has passed, because the unchanged moment is not checked again", async () => {
        // Saved with seconds (the API allows it); the form sends it back to the minute.
        const at = NOW + 90_000;
        const sentBack = NOW + 60_000;
        const triggerId = await create({ at, kind: "time" });

        vi.setSystemTime(at + 1);
        await as().mutation(updateTrigger as never, { eventSource: { at: sentBack, kind: "time" }, name: "Renamed", triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ eventSource: { at, kind: "time" }, name: "Renamed" });

        // A different moment is still held to the future.
        await expect(as().mutation(updateTrigger as never, { eventSource: { at: at - 120_000, kind: "time" }, triggerId } as never)).rejects.toThrow("future");
    });

    it("keep their next check when a zone or an expression is sent with an edit", async () => {
        const triggerId = await create(PAGE);

        await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);
        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: NOW + 900_000 }));
        await as().mutation(updateTrigger as never, { timezone: "Europe/Berlin", triggerId } as never);

        const afterZone = await readTrigger(triggerId);

        expect(afterZone.nextTriggerAt).toBe(NOW + 900_000);

        await as().mutation(updateTrigger as never, { cronExpression: "0 9 * * 1", triggerId } as never);

        const afterCron = await readTrigger(triggerId);

        expect(afterCron.nextTriggerAt).toBe(NOW + 900_000);
    });

    it("are listed with their condition and how the watching is going", async () => {
        const triggerId = await create(PAGE);
        const listing = (await as().query(getTriggers as never, {} as never)) as Record<string, unknown>[];
        const [listed] = listing;

        expect(listed).toMatchObject({ _id: triggerId, eventSource: { kind: "page" }, eventStatus: { checkedAt: null, checkFailures: 0, firedAt: null } });
    });

    it("start a manual test run on their own instruction, whatever was typed as the schedule input", async () => {
        const triggerId = await create(PAGE);

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { inputTemplate: "Summarise it" }));
        await as().action(testRunTrigger as never, { triggerId } as never);

        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ ignoreDisabled: true, manual: true, payload: undefined, triggerId }]);
    });

    it("keep a legacy event row without a condition from being switched on", async () => {
        const triggerId = (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    enabled: false,
                    model: "m",
                    name: "Old event",
                    triggerCount: 0,
                    type: "event",
                    updatedAt: 1,
                    userId: "user-a",
                }),
        )) as string;

        await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never)).rejects.toThrow("no condition");
        expect(await readTrigger(triggerId)).toMatchObject({ enabled: false, name: "Old event", type: "event" });
    });
});

describe("testRunTrigger", () => {
    // The run reads the trigger when it starts, after this action returned. Enabling the
    // trigger only for the action's length meant a disabled trigger never ran.
    it("runs a disabled trigger without enabling it", async () => {
        const as = signedIn(harness, "user-a");
        const { triggerId } = (await as.mutation(
            createTrigger as never,
            { cronExpression: "0 9 * * 1", model: "m", name: "Daily", type: "schedule" } as never,
        )) as {
            triggerId: string;
        };
        const before = await readTrigger(triggerId);

        await as.action(testRunTrigger as never, { triggerId } as never);

        // No payload: the run uses the schedule's own input, not the generic test text a webhook gets.
        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ ignoreDisabled: true, manual: true, triggerId }]);

        const after = await readTrigger(triggerId);

        expect(after.enabled).toBe(false);
        expect(after.updatedAt).toBe(before.updatedAt);
    });

    it("passes a test payload the user typed to a disabled schedule's manual run", async () => {
        const as = signedIn(harness, "user-a");
        const { triggerId } = (await as.mutation(
            createTrigger as never,
            { cronExpression: "0 9 * * 1", model: "m", name: "Daily", type: "schedule" } as never,
        )) as {
            triggerId: string;
        };

        await as.action(testRunTrigger as never, { testPayload: "summarise the inbox", triggerId } as never);

        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ ignoreDisabled: true, manual: true, payload: "summarise the inbox", triggerId }]);
    });
});

describe("updateTrigger on a new schedule", () => {
    const NOW = Date.parse("2026-03-12T10:30:00Z");

    const insertSchedule = async (enabled: boolean): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggers", {
                    createdAt: NOW,
                    cronExpression: "0 9 * * 1",
                    enabled,
                    model: "m",
                    name: "Weekly",
                    nextTriggerAt: findNextCronTime("0 9 * * 1", NOW),
                    triggerCount: 0,
                    type: "schedule",
                    updatedAt: NOW,
                    userId: "user-a",
                }),
        );

    beforeEach(() => {
        harness.close();
        harness = lunoraTest(schema as never, { now: NOW } as never);
    });

    it("moves the next run to the new schedule", async () => {
        const triggerId = await insertSchedule(true);

        await harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { cronExpression: "0 12 * * *", triggerId } as never);

        const updated = await readTrigger(triggerId);

        expect(updated.nextTriggerAt).toBe(findNextCronTime("0 12 * * *", NOW));
        expect(updated.nextTriggerAt).toBe(Date.parse("2026-03-12T12:00:00Z"));
    });

    it("keeps a due run the tick has not taken when the expression is re-saved unchanged", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule(true);

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { cronExpression: "0 9 * * 1", triggerId } as never);

        const kept = await readTrigger(triggerId);

        expect(kept.nextTriggerAt).toBe(due);
    });

    it("refuses a schedule that never fires on an enabled trigger, and clears the time on a disabled one", async () => {
        const as = signedIn(harness, "user-a");
        const enabledId = await insertSchedule(true);

        await expect(as.mutation(updateTrigger as never, { cronExpression: "0 9 30 2 *", triggerId: enabledId } as never)).rejects.toThrow("never fires");

        const disabledId = await insertSchedule(false);

        await as.mutation(updateTrigger as never, { cronExpression: "0 9 30 2 *", triggerId: disabledId } as never);

        expect("nextTriggerAt" in (await readTrigger(disabledId))).toBe(false);
    });
});

const asOwner = () => signedIn(harness, "user-a");
const webhook = { model: "m", name: "Hook", type: "webhook" };
const dailySchedule = { cronExpression: "0 9 * * 1", model: "m", name: "Daily", type: "schedule" };

/** Create a webhook trigger as the owner and read the stored row back. */
const createWebhook = async (args: Record<string, unknown> = {}): Promise<{ row: any; triggerId: string }> => {
    const { triggerId } = (await asOwner().mutation(createTrigger as never, { ...webhook, ...args } as never)) as { triggerId: string };

    return { row: await readTrigger(triggerId), triggerId };
};

describe("updateTrigger and the trigger's time zone", () => {
    const NOW = Date.parse("2026-07-01T00:00:00Z");

    const insertSchedule = async (timezone: string | undefined): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggers", {
                    createdAt: NOW,
                    cronExpression: "0 9 * * *",
                    enabled: true,
                    model: "m",
                    name: "Daily",
                    nextTriggerAt: findNextCronTime("0 9 * * *", NOW, timezone),
                    triggerCount: 0,
                    type: "schedule",
                    updatedAt: NOW,
                    userId: "user-a",
                    ...(timezone !== undefined && { timezone }),
                }),
        );

    beforeEach(() => {
        harness.close();
        harness = lunoraTest(schema as never, { now: NOW } as never);
    });

    it("moves the next run when only the zone changes", async () => {
        const triggerId = await insertSchedule(undefined);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(Date.parse("2026-07-01T09:00:00Z"));

        await harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { timezone: "America/New_York", triggerId } as never);

        const updated = await readTrigger(triggerId);

        expect(updated.timezone).toBe("America/New_York");
        expect(updated.nextTriggerAt).toBe(Date.parse("2026-07-01T13:00:00Z"));
    });

    it("leaves the next run and the marker alone when an edit re-sends the same zone", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule("America/New_York");

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await asOwner().mutation(updateTrigger as never, { name: "Renamed", timezone: "America/New_York", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(due);
        expect(row.timezone).toBe("America/New_York");
    });

    it("does not treat an empty zone as a change", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule("America/New_York");

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await asOwner().mutation(updateTrigger as never, { timezone: "", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(due);
        expect(row.timezone).toBe("America/New_York");
    });

    it("keeps the run time of a schedule stored without a zone when it is renamed", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule(undefined);

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await asOwner().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.name).toBe("Renamed");
        expect(row.nextTriggerAt).toBe(due);
        expect(row.timezone).toBeUndefined();
    });

    it("moves a zone-aware schedule back to UTC", async () => {
        const triggerId = await insertSchedule("America/New_York");

        await asOwner().mutation(updateTrigger as never, { timezone: "UTC", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.timezone).toBe("UTC");
        expect(row.nextTriggerAt).toBe(Date.parse("2026-07-01T09:00:00Z"));
    });

    it("arms a schedule with a stored zone in that zone, with no marker", async () => {
        const triggerId = await insertSchedule("Asia/Tokyo");

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { enabled: false, nextTriggerAt: NOW - 1 }));
        await asOwner().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(Date.parse("2026-07-02T00:00:00Z"));
    });

    it("moves the next run when the expression and the zone are saved together", async () => {
        const triggerId = await insertSchedule("America/New_York");

        await harness
            .withIdentity({ userId: "user-a" } as never)
            .mutation(updateTrigger as never, { cronExpression: "0 9 * * *", timezone: "Europe/Berlin", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(Date.parse("2026-07-01T07:00:00Z"));
    });

    it("keeps a due run the tick has not taken when the same zone is re-saved", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule("America/New_York");

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await harness
            .withIdentity({ userId: "user-a" } as never)
            .mutation(updateTrigger as never, { cronExpression: "0 9 * * *", timezone: "America/New_York", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(due);
    });

    it("does not treat UTC and a missing zone as a change", async () => {
        const due = NOW - 60_000;
        const triggerId = await insertSchedule(undefined);

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { nextTriggerAt: due }));
        await harness.withIdentity({ userId: "user-a" } as never).mutation(updateTrigger as never, { timezone: "UTC", triggerId } as never);

        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(due);
    });

    it("arms an enabled schedule in its zone", async () => {
        const triggerId = await insertSchedule("Asia/Tokyo");

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { enabled: false, nextTriggerAt: NOW - 1 }));
        await harness.withIdentity({ userId: "user-a" } as never).mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);

        // 09:00 in Tokyo (UTC+9) is 00:00Z.
        const row = await readTrigger(triggerId);

        expect(row.nextTriggerAt).toBe(Date.parse("2026-07-02T00:00:00Z"));
    });
});

describe("webhook payload filters", () => {
    const as = asOwner;
    const filter = { op: "equals", path: "action", value: "opened" };

    it("stores a valid set on create, replaces it on update and clears it with an empty set", async () => {
        const { triggerId } = await createWebhook({ filters: [filter] });

        const storedFilters = async () => {
            const row = await readTrigger(triggerId);

            return row.filters;
        };

        expect(await storedFilters()).toEqual([filter]);

        const next = { op: "exists", path: "pull_request.number" };

        await as().mutation(updateTrigger as never, { filters: [next], triggerId } as never);
        expect(await storedFilters()).toEqual([next]);

        await as().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);
        expect(await storedFilters()).toEqual([next]);

        await as().mutation(updateTrigger as never, { filters: [], triggerId } as never);
        expect(await storedFilters()).toBeUndefined();
    });

    it("refuses more than 10 filters, a path past 8 segments, and a comparison without a value", async () => {
        const tooMany = Array.from({ length: 11 }, (_, index) => {
            return { ...filter, value: String(index) };
        });

        await expect(as().mutation(createTrigger as never, { ...webhook, filters: tooMany } as never)).rejects.toThrow("at most 10");
        await expect(as().mutation(createTrigger as never, { ...webhook, filters: [{ op: "exists", path: "a.b.c.d.e.f.g.h.i" }] } as never)).rejects.toThrow(
            "8 deep",
        );
        await expect(as().mutation(createTrigger as never, { ...webhook, filters: [{ op: "equals", path: "a" }] } as never)).rejects.toThrow("needs a value");
    });

    it("refuses a path longer than the argument cap", async () => {
        await expect(as().mutation(createTrigger as never, { ...webhook, filters: [{ op: "exists", path: "a".repeat(201) }] } as never)).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.filters"),
        });
    });

    it("keeps filters to webhook triggers", async () => {
        await expect(as().mutation(createTrigger as never, { ...dailySchedule, filters: [filter] } as never)).rejects.toThrow("Only a webhook trigger");

        const { triggerId } = (await as().mutation(createTrigger as never, dailySchedule as never)) as { triggerId: string };

        await expect(as().mutation(updateTrigger as never, { filters: [filter], triggerId } as never)).rejects.toThrow("Only a webhook trigger");
    });
});

/** What the argument validator names when it refuses. */
const PRESET_ARGUMENT = /webhookPreset/u;
const SCHEME_ARGUMENT = /webhookSignatureScheme/u;

describe("webhook provider presets", () => {
    const preset = { event: "pull_request_opened", provider: "github" } as const;

    it("stores the event's filters and the provider's scheme", async () => {
        const merged = { event: "pull_request_merged", provider: "github" } as const;
        const { row } = await createWebhook({ webhookPreset: merged });

        expect(row.webhookSignatureScheme).toBe(compileWebhookPreset(merged).scheme);
        expect(row.filters).toEqual(compileWebhookPreset(merged).filters);
    });

    it("stores the GitLab scheme for a GitLab preset", async () => {
        const opened = { event: "merge_request_opened", provider: "gitlab" } as const;
        const { row } = await createWebhook({ webhookPreset: opened });

        expect(row.webhookSignatureScheme).toBe("gitlab-token");
        expect(row.filters).toEqual(compileWebhookPreset(opened).filters);
    });

    it("stores 'timestamped' for a hand-written webhook with no scheme, and the scheme it names otherwise", async () => {
        const unnamed = await createWebhook();
        const named = await createWebhook({ webhookSignatureScheme: "gitlab-token" });

        expect(unnamed.row.webhookSignatureScheme).toBe("timestamped");
        expect(named.row.webhookSignatureScheme).toBe("gitlab-token");
    });

    it("does not accept an event that belongs to another provider", async () => {
        await expect(
            asOwner().mutation(createTrigger as never, { ...webhook, webhookPreset: { event: "merge_request_merged", provider: "github" } } as never),
        ).rejects.toThrow(PRESET_ARGUMENT);

        // The same call with the provider's own event is accepted, so the refusal is the pairing.
        await expect(createWebhook({ webhookPreset: { event: "pull_request_merged", provider: "github" } })).resolves.toBeDefined();
    });

    it("refuses a preset together with filters", async () => {
        await expect(
            asOwner().mutation(createTrigger as never, { ...webhook, filters: [{ op: "exists", path: "a" }], webhookPreset: preset } as never),
        ).rejects.toThrow("sets its own filters");
    });

    it("refuses an explicit scheme that is not the provider's", async () => {
        await expect(
            asOwner().mutation(createTrigger as never, { ...webhook, webhookPreset: preset, webhookSignatureScheme: "gitlab-token" } as never),
        ).rejects.toThrow("does not match the provider");
    });

    it("accepts an explicit scheme that is the provider's", async () => {
        const { row } = await createWebhook({ webhookPreset: preset, webhookSignatureScheme: "native" });

        expect(row.webhookSignatureScheme).toBe("native");
    });

    it("keeps a preset and a scheme to webhook triggers", async () => {
        await expect(asOwner().mutation(createTrigger as never, { ...dailySchedule, webhookPreset: preset } as never)).rejects.toThrow(
            "Only a webhook trigger has a provider preset",
        );
        await expect(asOwner().mutation(createTrigger as never, { ...dailySchedule, webhookSignatureScheme: "native" } as never)).rejects.toThrow(
            "Only a webhook trigger has a signature scheme",
        );
    });

    it("does not accept the Linear scheme", async () => {
        await expect(asOwner().mutation(createTrigger as never, { ...webhook, webhookSignatureScheme: "linear" } as never)).rejects.toThrow(SCHEME_ARGUMENT);
    });
});

describe("getTriggerExecutions", () => {
    const as = () => signedIn(harness, "user-a");

    const seed = async (completed: number) => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("triggerExecutions", { startedAt: completed + 1, status: "filtered", triggerId });

            for (let n = 1; n <= completed; n += 1) {
                await ctx.db.insert("triggerExecutions", { startedAt: n, status: "completed", triggerId });
            }
        });

        return triggerId;
    };

    it("returns the full 100 rows at the top of the range, the filtered row among them", async () => {
        const triggerId = await seed(110);
        const rows = (await as().query(getTriggerExecutions as never, { limit: 100, triggerId } as never)) as { status: string }[];

        expect(rows).toHaveLength(100);
        expect(rows[0]?.status).toBe("filtered");
    });

    it("lists the prompt a run settled with, and keeps the first settlement's prompt", async () => {
        const triggerId = await seed(0);
        const executionId = await harness.run(async (ctx: any) => await ctx.db.insert("triggerExecutions", { startedAt: 500, status: "running", triggerId }));
        // The run's thread exists: a prompt is shown only while its thread is there and unlocked.
        const threadId = await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }));

        await harness.run(
            async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, prompt: "Summarise the issue", status: "completed", threadId }),
        );
        // A second settlement (a redelivered catch path) must not overwrite the row's prompt.
        await harness.run(async (ctx: any) => await ctx.runMutation(updateExecution, { executionId, prompt: "other", status: "failed" }));

        const rows = (await as().query(getTriggerExecutions as never, { limit: 5, triggerId } as never)) as { prompt: string | null; status: string }[];
        const settled = rows.find((row) => row.status === "completed");

        expect(settled?.prompt).toBe("Summarise the issue");
        expect(rows.find((row) => row.status === "filtered")?.prompt).toBeNull();
    });

    it("accepts the bounds 1 and 100 and refuses 0, 101, fractions and non-finite limits", async () => {
        const triggerId = await seed(2);

        expect(await as().query(getTriggerExecutions as never, { limit: 1, triggerId } as never)).toHaveLength(1);
        expect(await as().query(getTriggerExecutions as never, { limit: 100, triggerId } as never)).toHaveLength(3);

        for (const limit of [0, 101, -1, 1.5, NaN, Infinity]) {
            await expect(as().query(getTriggerExecutions as never, { limit, triggerId } as never)).rejects.toMatchObject({
                code: "VALIDATION_ERROR",
                message: expect.stringContaining("args.limit"),
            });
        }
    });
});

describe("run prompts", () => {
    const as = () => signedIn(harness, "user-a");

    it("keeps the prompt of a run whose first settlement is a failure", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };
        const executionId = await harness.run(async (ctx: any) => await ctx.db.insert("triggerExecutions", { startedAt: 7, status: "running", triggerId }));

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(updateExecution, { error: "The model failed", executionId, prompt: "Summarise the issue", status: "failed" }),
        );

        const rows = (await as().query(getTriggerExecutions as never, { limit: 5, triggerId } as never)) as { prompt: string | null; status: string }[];

        expect(rows.find((row) => row.status === "failed")?.prompt).toBe("Summarise the issue");
    });

    it("hides a run's prompt while its thread is locked, and once the thread is gone", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };
        const threadId = (await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" });

            await ctx.db.insert("triggerExecutions", { prompt: "Summarise the issue", startedAt: 1, status: "completed", threadId: id, triggerId });

            return id;
        })) as string;
        const prompt = async () => ((await as().query(getTriggerExecutions as never, { triggerId } as never)) as { prompt: string | null }[])[0]?.prompt;

        expect(await prompt()).toBe("Summarise the issue");

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));

        expect(await prompt()).toBeNull();

        // A locked thread can be deleted without its passcode: its prompt does not come back.
        await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));

        expect(await prompt()).toBeNull();
    });

    const SWEEP_NOW = 1_800_000_000_000;

    describe("the prompt sweep", () => {
        beforeEach(() => {
            vi.useFakeTimers({ now: SWEEP_NOW, toFake: ["Date"] });
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("clears a saved prompt once its expiry has passed, and keeps the run itself", async () => {
            const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as {
                triggerId: string;
            };
            const [expired, active] = await harness.run(async (ctx: any) => [
                await ctx.db.insert("triggerExecutions", { prompt: "old", promptExpiresAt: SWEEP_NOW - 1, startedAt: 1, status: "completed", triggerId }),
                await ctx.db.insert("triggerExecutions", { prompt: "new", promptExpiresAt: SWEEP_NOW + 60_000, startedAt: 2, status: "completed", triggerId }),
            ]);

            await harness.run(async (ctx: any) => await ctx.runMutation(pruneExpiredRunPrompts, {}));

            const [cleared, kept] = await harness.run(async (ctx: any) => [
                await ctx.db.get("triggerExecutions", expired),
                await ctx.db.get("triggerExecutions", active),
            ]);

            expect(cleared).toMatchObject({ status: "completed" });
            expect(cleared?.prompt).toBeUndefined();
            expect(kept?.prompt).toBe("new");
        });

        it("clears an expired prompt even when a full batch of runs has no expiry", async () => {
            const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as {
                triggerId: string;
            };
            const expired = await harness.run(async (ctx: any) => {
                for (let n = 0; n < 17; n += 1) {
                    await ctx.db.insert("triggerExecutions", { startedAt: n, status: "completed", triggerId });
                }

                return await ctx.db.insert("triggerExecutions", {
                    prompt: "old",
                    promptExpiresAt: SWEEP_NOW - 1,
                    startedAt: 99,
                    status: "completed",
                    triggerId,
                });
            });

            await harness.run(async (ctx: any) => await ctx.runMutation(pruneExpiredRunPrompts, {}));

            const cleared = (await harness.run(async (ctx: any) => await ctx.db.get("triggerExecutions", expired))) as { prompt?: string } | null;

            expect(cleared?.prompt).toBeUndefined();
        });
    });

    it("exports a trigger with the prompt and payload its settled run was given, and never its webhook secret", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("triggerExecutions", {
                    payload: '{"ref":"main"}',
                    prompt: "Summarise the issue",
                    startedAt: 5,
                    status: "completed",
                    triggerId,
                }),
        );

        const exported = (await harness.run(async (ctx: any) => {
            const { triggers } = await ctx.runQuery(collectTriggersForExport, { userId: "user-a" });
            const { readBytes, runs } = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" });
            const foreign = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-b" });

            return { foreign, readBytes, runs, triggers };
        })) as {
            foreign: { readBytes: number; runs: unknown[] };
            readBytes: number;
            runs: { payload: string | null; payloadTruncated: boolean; prompt: string | null }[];
            triggers: { name: string }[];
        };
        const [trigger] = exported.triggers;

        expect(trigger).toMatchObject({
            failureStreak: 0,
            lastSuccessStartedAt: null,
            lastTriggeredAt: null,
            name: "Hook",
            nextTriggerAt: null,
            triggerCount: 0,
        });
        expect(trigger).toHaveProperty("enabledAt");

        // A pending run's payload can quote a watched thread: the export keeps the firing, not the text.
        const watched = await harness.run(async (ctx: any) => {
            await ctx.db.patch("triggers", triggerId, { eventState: { checkFailures: 0, pendingRun: { firing: 7, payload: "quoted reply" } } });
            const { triggers } = await ctx.runQuery(collectTriggersForExport, { userId: "user-a" });

            return (triggers as { eventState: { pendingRun?: { firing: number; payload?: string } } }[])[0]?.eventState.pendingRun;
        });

        expect(watched).toEqual({ firing: 7, payload: undefined });

        expect(trigger).toHaveProperty("updatedAt");
        // The whole row is counted, so the read is larger than what the export keeps of it.
        expect(exported.readBytes).toBeGreaterThan(JSON.stringify(exported.runs[0]).length);
        expect(exported.foreign.readBytes).toBe(0);

        // A body cut at the export limit keeps an emoji on the boundary whole or leaves it out, never half of it.
        const emoji = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("triggerExecutions", {
                payload: `${"x".repeat(MAX_PAYLOAD_LENGTH - 1)}\u{1F600}tail`,
                startedAt: 9,
                status: "completed",
                triggerId,
            });
            const { runs } = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" });

            return (runs as { payload: string; payloadTruncated: boolean }[]).find((run) => run.payload.startsWith("x")) ?? id;
        });

        expect(emoji).toMatchObject({ payload: "x".repeat(MAX_PAYLOAD_LENGTH - 1), payloadTruncated: true });

        // The same holds for its runs: a thread watcher's run keeps its status, but not the quoted text.
        const watcherRun = await harness.run(async (ctx: any) => {
            await ctx.db.patch("triggers", triggerId, { eventSource: { kind: "thread", threadId: "t-watched" } });
            const { runs } = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" });

            return (runs as { payload: string | null; prompt: string | null; status: string }[])[0];
        });

        expect(watcherRun).toMatchObject({ payload: null, prompt: null, status: "completed" });
        expect(exported.runs[0]).toMatchObject({ payload: '{"ref":"main"}', payloadTruncated: false, prompt: "Summarise the issue" });
        expect(exported.foreign.runs).toEqual([]);
        expect(trigger).not.toHaveProperty("webhookSecret");
    });

    it("exports where an assistant-created reminder came from: its chat and the call that made it, null for one the person made", async () => {
        await as().mutation(createTrigger as never, { model: "m", name: "Mine", type: "webhook" } as never);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("triggers", {
                createdAt: 1,
                createdBy: "agent",
                enabled: true,
                eventSource: { at: 5_000_000_000_000, kind: "time" },
                model: "m",
                name: "Reminder",
                sourceThreadId: "thread-1",
                sourceToolCallId: "call-1",
                triggerCount: 0,
                type: "event",
                updatedAt: 1,
                userId: "user-a",
            });
        });

        const { triggers } = (await harness.run(async (ctx: any) => await ctx.runQuery(collectTriggersForExport, { userId: "user-a" }))) as {
            triggers: { name: string; sourceThreadId: string | null; sourceToolCallId: string | null }[];
        };
        const byName = (name: string) => triggers.find((trigger) => trigger.name === name);

        expect(byName("Reminder")).toMatchObject({ sourceThreadId: "thread-1", sourceToolCallId: "call-1" });
        expect(byName("Mine")).toMatchObject({ sourceThreadId: null, sourceToolCallId: null });
    });

    it("exports every run of a trigger across the run pages, newest first", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await harness.run(async (ctx: any) => {
            for (let n = 0; n < 45; n += 1) {
                await ctx.db.insert("triggerExecutions", { startedAt: n, status: "completed", triggerId });
            }
        });

        const exported = (await harness.run(async (ctx: any) => {
            const pages = await collectAllTriggers(
                async (cursor) => await ctx.runQuery(collectTriggersForExport, { cursor, userId: "user-a" }),
                async (id, cursor) => await ctx.runQuery(collectTriggerRunsForExport, { cursor, triggerId: id, userId: "user-a" }),
                Number.MAX_SAFE_INTEGER,
                Number.MAX_SAFE_INTEGER,
            );

            return pages.triggers as { runs: { startedAt: number }[]; runsTruncated?: boolean }[];
        })) as { runs: { startedAt: number }[]; runsTruncated?: boolean }[];

        expect(exported[0]?.runs.map((run) => run.startedAt)).toEqual(Array.from({ length: 45 }, (_, index) => 44 - index));
        expect(exported[0]?.runsTruncated).toBeUndefined();
    });

    it("counts each trigger's whole row as read, on its page and again on each of its run pages", async () => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("triggers", triggerId, { systemPrompt: "p".repeat(50_000) });
        });

        const read = (await harness.run(async (ctx: any) => {
            const triggersPage = await ctx.runQuery(collectTriggersForExport, { userId: "user-a" });
            const runsPage = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" });

            return { runs: runsPage.readBytes, triggers: triggersPage.readBytes };
        })) as { runs: number; triggers: number };

        // A run page with no runs still read the trigger's row, its long prompt included.
        expect(read.triggers).toBeGreaterThan(50_000);
        expect(read.runs).toBeGreaterThan(50_000);
    });

    it("reports what it actually read, so an account with no triggers leaves its whole read budget to later sections", async () => {
        const collect = async (triggers: { id: string }[]) =>
            await collectAllTriggers(
                async () => {
                    return { cursor: null, triggers };
                },
                async () => {
                    return { cursor: null, readBytes: 500, runs: [] };
                },
                Number.MAX_SAFE_INTEGER,
                12 * 1024 * 1024,
            );

        const none = await collect([]);
        const one = await collect([{ id: "a" }]);

        expect(none.readBytes).toBe(0);
        expect(one.readBytes).toBe(JSON.stringify({ id: "a" }).length + 500);
    });

    it("exports every trigger across the export pages, with the settings a bot routine keeps", async () => {
        for (let n = 0; n < 7; n += 1) {
            await as().mutation(createTrigger as never, { model: "m", name: `Hook ${String(n)}`, type: "webhook" } as never);
        }

        const exported = (await harness.run(async (ctx: any) => {
            const pages = await collectAllTriggers(
                async (cursor) => await ctx.runQuery(collectTriggersForExport, { cursor, userId: "user-a" }),
                async (triggerId, cursor) => await ctx.runQuery(collectTriggerRunsForExport, { cursor, triggerId, userId: "user-a" }),
                Number.MAX_SAFE_INTEGER,
                Number.MAX_SAFE_INTEGER,
            );

            return pages.triggers as { botId: unknown; name: string; quietWhenEmpty: unknown; searchMode: unknown }[];
        })) as { botId: unknown; name: string; quietWhenEmpty: unknown; searchMode: unknown }[];

        expect(exported).toHaveLength(7);
        expect(new Set(exported.map((trigger) => trigger.name)).size).toBe(7);
        expect(exported[0]).toMatchObject({ botId: null, quietWhenEmpty: null, searchMode: null });
    });

    it("exports runs newest first across pages until the budget, then marks each trigger whose runs were cut", async () => {
        const run = (startedAt: number) => {
            return { payload: "x".repeat(40), startedAt };
        };
        const pages: Record<string, { cursor: string | null; readBytes: number; runs: { payload: string; startedAt: number }[] }[]> = {
            a: [
                { cursor: "a2", readBytes: 600, runs: [run(9), run(8)] },
                { cursor: null, readBytes: 600, runs: [run(7), run(6)] },
            ],
            b: [{ cursor: null, readBytes: 300, runs: [run(5)] }],
            c: [{ cursor: null, readBytes: 0, runs: [] }],
        };
        const triggerRows = [{ id: "a" }, { id: "b" }, { id: "c" }];
        const collect = async (maxBytes: number, maxReadBytes: number) => {
            const reads: string[] = [];
            const { triggers } = await collectAllTriggers(
                async () => {
                    return { cursor: null, triggers: triggerRows };
                },
                async (triggerId, cursor) => {
                    reads.push(`${triggerId}:${String(cursor)}`);

                    return (cursor === null ? pages[triggerId]?.[0] : pages[triggerId]?.[1]) ?? { cursor: null, readBytes: 0, runs: [] };
                },
                maxBytes,
                maxReadBytes,
            );

            return { reads, triggers };
        };
        const settings = triggerRows.slice(0, 2).reduce((sum, trigger) => sum + JSON.stringify(trigger).length, 0);

        // Written budget: three runs fit. Once it is spent no run is read again.
        const written = await collect(settings + 3 * JSON.stringify(run(9)).length, Number.MAX_SAFE_INTEGER);

        expect(written.triggers).toEqual([
            { ...triggerRows[0], oldestExportedStartedAt: 7, runs: [run(9), run(8), run(7)], runsTruncated: true },
            { ...triggerRows[1], oldestExportedStartedAt: null, runs: [], runsTruncated: true },
            // No run is read past the budget, so a trigger is marked as cut whether it has runs or not.
            { ...triggerRows[2], oldestExportedStartedAt: null, runs: [], runsTruncated: true },
        ]);
        expect(written.reads).toEqual(["a:null", "a:a2"]);

        // Read budget: whole rows are read even when the export is small, so reading stops once the first page spent it.
        const read = await collect(Number.MAX_SAFE_INTEGER, 500);

        expect(read.triggers[0]).toEqual({ ...triggerRows[0], oldestExportedStartedAt: 8, runs: [run(9), run(8)], runsTruncated: true });
        expect(read.reads).toEqual(["a:null"]);

        // Settings alone spend the written budget: no run page is read for any trigger.
        const settingsOnly = await collect(1, Number.MAX_SAFE_INTEGER);

        expect(settingsOnly.reads).toEqual([]);
    });
});

describe("deleteTrigger", () => {
    const as = () => signedIn(harness, "user-a");

    const seed = async (deliveries: number) => {
        const { triggerId } = (await as().mutation(createTrigger as never, { model: "m", name: "Hook", type: "webhook" } as never)) as { triggerId: string };

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("triggerExecutions", { startedAt: 1, status: "completed", triggerId });

            for (let n = 0; n < deliveries; n += 1) {
                await ctx.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: TRIGGER_DELIVERY_CLAIM_TTL_MS,
                    key: `${triggerId}:evt-${String(n)}:digest`,
                    scope: TRIGGER_DELIVERY_SCOPE,
                });
            }
        });

        return triggerId;
    };

    const claimKeys = async (): Promise<string[]> => {
        const rows = await harness.run(async (ctx: any) => await ctx.db.query("idempotencyClaims").collect());

        return rows.map((row: { key: string }) => row.key);
    };

    it("removes the trigger's delivery claims with it, and nobody else's", async () => {
        const triggerId = await seed(3);
        const other = await seed(2);

        // A delivery id is header text: one with a character past the BMP sorts above any U+FFFF bound.
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("idempotencyClaims", { claimedAt: 1, expiresAt: 2, key: `${triggerId}:😀:digest`, scope: TRIGGER_DELIVERY_SCOPE }),
        );

        await as().mutation(deleteTrigger as never, { triggerId } as never);

        expect(await readTrigger(triggerId)).toBeNull();
        expect(await readTrigger(other)).not.toBeNull();
        const remaining = await claimKeys();

        expect(remaining).toHaveLength(2);
        expect(remaining.every((key) => key.startsWith(`${other}:`))).toBe(true);
        expect(harness.scheduler.list()).toEqual([]);
    });

    it("deletes one batch of runs and hands the rest to a scheduled purge", async () => {
        const triggerId = await seed(0);

        await harness.run(async (ctx: any) => {
            for (let n = 0; n < 1000; n += 1) {
                await ctx.db.insert("triggerExecutions", { startedAt: 10 + n, status: "completed", triggerId });
            }
        });

        const runs = async (): Promise<number> => {
            const rows = await harness.run(async (ctx: any) => await ctx.db.query("triggerExecutions").collect());

            return rows.length;
        };
        const before = await runs();

        await as().mutation(deleteTrigger as never, { triggerId } as never);

        expect(await readTrigger(triggerId)).toBeNull();
        expect(await runs()).toBe(before - TRIGGER_RUN_BATCH);
        expect(harness.scheduler.list().map((job) => job.args)).toContainEqual({ triggerId });

        for (let call = 0; call < 60 && (await runs()) > 0; call += 1) {
            await harness.run(async (ctx: any) => await ctx.runMutation(purgeTriggerExecutions, { triggerId }));
        }

        expect(await runs()).toBe(0);
    });

    it("reads and deletes one batch of runs per call, small enough to read whole when every run holds a body near 1 MiB", async () => {
        const triggerId = await seed(0);
        const total = 60;

        await harness.run(async (ctx: any) => {
            for (let n = 0; n < total; n += 1) {
                await ctx.db.insert("triggerExecutions", { startedAt: 10 + n, status: "completed", triggerId });
            }
        });

        const count = async (): Promise<number> => {
            const rows = await harness.run(
                async (ctx: any) =>
                    await ctx.db
                        .query("triggerExecutions")
                        .withIndex("by_triggerId_startedAt", (q: any) => q.eq("triggerId", triggerId))
                        .collect(),
            );

            return rows.length;
        };

        const before = await count();

        expect(before).toBeGreaterThanOrEqual(total);

        await harness.run(async (ctx: any) => await ctx.runMutation(purgeTriggerExecutions, { triggerId }));

        const deleted = before - (await count());

        expect(deleted).toBe(TRIGGER_RUN_BATCH);
        // A batch is read whole: a run near 1 MiB times the batch must stay under the shard's 32 MiB read limit.
        expect(deleted * 1024 * 1024).toBeLessThan(32 * 1024 * 1024);
    });

    it("schedules the run purge with a retry that never gives up, from the delete and from the purge itself", async () => {
        const triggerId = await seed(0);

        await harness.run(async (ctx: any) => {
            for (let n = 0; n < TRIGGER_RUN_BATCH * 2 + 5; n += 1) {
                await ctx.db.insert("triggerExecutions", { startedAt: 10 + n, status: "completed", triggerId });
            }
        });
        vi.mocked(runAfterWithRetry).mockClear();

        await as().mutation(deleteTrigger as never, { triggerId } as never);
        await harness.run(async (ctx: any) => await ctx.runMutation(purgeTriggerExecutions, { triggerId }));

        const purges = vi.mocked(runAfterWithRetry).mock.calls.filter((call) => (call[3] as { triggerId?: string }).triggerId === triggerId);

        expect(purges).toHaveLength(2);

        for (const call of purges) {
            expect(call[4]).toBe(CLEANUP_RETRY);
        }

        expect(CLEANUP_RETRY).toStrictEqual({ backoff: "exponential", baseMs: 60_000, forever: true });
    });

    it("schedules the delivery-claim purge with the retry that never gives up", async () => {
        const triggerId = await seed(CLAIM_PREFIX_BATCH + 4);

        vi.mocked(runAfterWithRetry).mockClear();
        await as().mutation(deleteTrigger as never, { triggerId } as never);

        const purge = vi.mocked(runAfterWithRetry).mock.calls.find((call) => (call[3] as { scope?: string }).scope === TRIGGER_DELIVERY_SCOPE);

        expect(purge).toBeDefined();
        expect(purge?.[4]).toBe(CLEANUP_RETRY);
    });

    it("hands what is left past one batch to a scheduled purge", async () => {
        const triggerId = await seed(CLAIM_PREFIX_BATCH + 4);

        await as().mutation(deleteTrigger as never, { triggerId } as never);

        expect(await claimKeys()).toHaveLength(4);
        expect(harness.scheduler.list().map((job) => job.args)).toEqual([{ prefix: `${triggerId}:`, scope: TRIGGER_DELIVERY_SCOPE }]);

        await harness.run(async (ctx: any) => await ctx.runMutation(purgeClaimsWithPrefix, { prefix: `${triggerId}:`, scope: TRIGGER_DELIVERY_SCOPE }));
        expect(await claimKeys()).toEqual([]);
    });
});

describe("a routine that checks first", () => {
    const NOW = 1_800_000_000_000;
    const PAGE = { kind: "page", url: "https://example.com/invoices" } as const;
    const TOKEN = "run-token-a";
    const as = () => signedIn(harness, "user-a");
    const create = async (extra: Record<string, unknown> = {}): Promise<string> => {
        const created = (await as().mutation(
            createTrigger as never,
            { cronExpression: "0 9 * * 1", model: "m", name: "Weekly", type: "schedule", ...extra } as never,
        )) as {
            triggerId: string;
        };

        return created.triggerId;
    };
    const run = async (function_: unknown, args: Record<string, unknown>): Promise<unknown> =>
        await harness.run(async (ctx: any) => await ctx.runMutation(function_, args));

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("is stored normalised, and listed without the cursors", async () => {
        const triggerId = await create({ precheck: { model: true, sources: [{ ...PAGE, selector: " #list " }] } });

        await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });

        const stored = await readTrigger(triggerId);
        const listing = (await as().query(getTriggers as never, {} as never)) as Record<string, unknown>[];
        const [listed] = listing;

        expect(stored.precheck).toEqual({ model: true, sources: [{ kind: "page", selector: "#list", url: PAGE.url }] });
        expect(listed?.precheck).toEqual(stored.precheck);
        expect(listed).not.toHaveProperty("precheckState");
    });

    it("is off by default, and a routine without it lists null", async () => {
        const triggerId = await create();

        const row1 = await readTrigger(triggerId);

        expect(row1.precheck).toBeUndefined();
        const listing = (await as().query(getTriggers as never, {} as never)) as Record<string, unknown>[];

        expect(listing[0]?.precheck).toBeNull();
    });

    it("is refused on a webhook, on an event trigger and on a task-less source it cannot check", async () => {
        const base = { model: "m", name: "x", precheck: { sources: [PAGE] } };

        await expect(as().mutation(createTrigger as never, { ...base, type: "webhook" } as never)).rejects.toThrow("scheduled routine");
        await expect(as().mutation(createTrigger as never, { ...base, eventSource: PAGE, type: "event" } as never)).rejects.toThrow("scheduled routine");
        await expect(create({ precheck: { sources: [{ kind: "page", url: "http://127.0.0.1/admin" }] } })).rejects.toThrow("public");
        await expect(create({ precheck: { sources: [] } })).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Pick between one and 3 sources to check first.",
        });
    });

    it("refuses a thread the caller cannot read, and accepts one they own", async () => {
        await expect(create({ precheck: { sources: [{ kind: "thread", threadId: "no-such-thread" }] } })).rejects.toThrow("Thread not found");

        const insertThread = async (userId: string): Promise<string> =>
            (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId }))) as string;
        const mine = await insertThread("user-a");
        const strangers = await insertThread("user-b");

        const createdId = await create({ precheck: { sources: [{ kind: "thread", threadId: mine }] } });
        const created = await readTrigger(createdId);

        expect(created.precheck).toEqual({
            sources: [{ kind: "thread", threadId: mine }],
        });
        await expect(create({ precheck: { sources: [{ kind: "thread", threadId: strangers }] } })).rejects.toThrow("Thread not found");
    });

    it("null removes the option and its cursors, and an edit that leaves it out keeps both", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });

        await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
        await run(settlePrecheck, { commit: [{ at: NOW, hash: "h", key: sourceKey(PAGE) }], keys: [sourceKey(PAGE)], startedAt: NOW, token: TOKEN, triggerId });
        await as().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);

        const kept = await readTrigger(triggerId);

        expect(kept.precheck).toBeDefined();
        expect(kept.precheckState.cursors).toHaveLength(1);

        await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);

        const cleared = await readTrigger(triggerId);

        expect(cleared.precheck).toBeUndefined();
        // The revision is kept and moved, so a re-add starts past every claim taken before the clear.
        expect(cleared.precheckState).toEqual({ cursors: [], rev: 2 });
    });

    describe("and the bot's computer", () => {
        const insertBot = async (computerEnabled = true): Promise<string> =>
            (await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("bots", {
                        computerEnabled,
                        createdAt: 1,
                        instructions: "i",
                        model: "m",
                        name: "Bot",
                        updatedAt: 1,
                        userId: "user-a",
                    }),
            )) as string;

        it("is no conflict with a computer flag the bot can no longer use: the check is saved, and the stale flag goes", async () => {
            const botId = await insertBot(false);
            const triggerId = await insertTrigger({ botComputer: true, botId });

            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never);

            const saved = await readTrigger(triggerId);

            expect(saved.precheck).toBeDefined();
            expect(saved.botComputer).toBeUndefined();

            // The bot's computer is turned on again: the routine does not get one back, and a save of the form still works.
            await harness.run(async (ctx: any) => await ctx.db.patch("bots", botId, { computerEnabled: true }));
            await as().mutation(updateTrigger as never, { name: "Renamed", precheck: { sources: [PAGE] }, triggerId } as never);

            const renamed = await readTrigger(triggerId);

            expect(renamed.name).toBe("Renamed");
            expect(renamed.botComputer).toBeUndefined();
        });

        it("stores no computer flag when the form submits one for a bot without a computer, and removing the check does not turn the computer on", async () => {
            const botId = await insertBot(false);
            const triggerId = await insertTrigger({ botComputer: true, botId });

            // The form sends the bot and the flag with every save, even when the computer switch is hidden.
            await as().mutation(updateTrigger as never, { botComputer: true, botId, precheck: { sources: [PAGE] }, triggerId } as never);

            const saved = await readTrigger(triggerId);

            expect(saved.precheck).toBeDefined();
            expect(saved.botComputer).toBeUndefined();

            // The bot gets its computer, and the owner removes the check: nothing gave the routine a computer in between.
            await harness.run(async (ctx: any) => await ctx.db.patch("bots", botId, { computerEnabled: true }));
            await as().mutation(updateTrigger as never, { botComputer: false, botId, precheck: null, triggerId } as never);

            const removed = await readTrigger(triggerId);

            expect(removed.precheck).toBeUndefined();
            expect(removed.botComputer).toBeUndefined();
        });

        it("leaves a stale computer flag alone on a routine that does not check first", async () => {
            const botId = await insertBot(false);
            const triggerId = await insertTrigger({ botComputer: true, botId });

            await as().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);

            const row = await readTrigger(triggerId);

            expect(row.botComputer).toBe(true);
        });

        it("is created for a bot whose computer is off even when the computer is asked for, without storing the flag", async () => {
            const botId = await insertBot(false);
            const triggerId = await create({ botComputer: true, botId, precheck: { sources: [PAGE] } });
            const row = await readTrigger(triggerId);

            expect(row.precheck).toBeDefined();
            expect(row.botComputer).toBeUndefined();
        });

        it("is refused on create when the routine also uses the computer", async () => {
            const botId = await insertBot();

            await expect(create({ botComputer: true, botId, precheck: { sources: [PAGE] } })).rejects.toThrow("cannot use the bot's computer");
        });

        it("is refused with a code that is a refusal of the request, not a server error", async () => {
            const botId = await insertBot();
            const quietId = await create({ botId, quietWhenEmpty: true });

            await expect(create({ botComputer: true, botId, precheck: { sources: [PAGE] } })).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(create({ botId, precheck: { sources: [PAGE] }, quietWhenEmpty: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId: quietId } as never)).rejects.toMatchObject({
                code: "BAD_REQUEST",
            });
        });

        it("is refused on update when the routine already uses the computer", async () => {
            const botId = await insertBot();
            const triggerId = await create({ botComputer: true, botId });

            await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never)).rejects.toThrow(
                "cannot use the bot's computer",
            );
            const row = await readTrigger(triggerId);

            expect(row.precheck).toBeUndefined();
        });

        it("refuses the computer on update when the routine already checks first", async () => {
            const botId = await insertBot();
            const triggerId = await create({ botId, precheck: { sources: [PAGE] } });

            await expect(as().mutation(updateTrigger as never, { botComputer: true, triggerId } as never)).rejects.toThrow("cannot use the bot's computer");
        });

        it("is refused together with quiet mode on create, and either one is refused on a routine that has the other", async () => {
            const botId = await insertBot();
            const quietId = await create({ botId, quietWhenEmpty: true });
            const checkingId = await create({ botId, precheck: { sources: [PAGE] } });

            await expect(create({ botId, precheck: { sources: [PAGE] }, quietWhenEmpty: true })).rejects.toThrow("cannot be quiet");
            await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId: quietId } as never)).rejects.toThrow(
                "cannot be quiet",
            );
            await expect(as().mutation(updateTrigger as never, { quietWhenEmpty: true, triggerId: checkingId } as never)).rejects.toThrow("cannot be quiet");

            // One request may swap them.
            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, quietWhenEmpty: false, triggerId: quietId } as never);

            const swapped = await readTrigger(quietId);

            expect(swapped.precheck).toBeDefined();
            expect(swapped.quietWhenEmpty).toBeUndefined();
        });

        it("lets one request swap them: the computer off and the check on", async () => {
            const botId = await insertBot();
            const triggerId = await create({ botComputer: true, botId });

            await as().mutation(updateTrigger as never, { botComputer: false, precheck: { sources: [PAGE] }, triggerId } as never);

            const row = await readTrigger(triggerId);

            expect(row.precheck).toBeDefined();
            expect(row.botComputer).toBeUndefined();
        });
    });

    it("lets a routine be renamed after a thread it checks was deleted, but not given a thread the caller cannot read", async () => {
        const threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }))) as string;
        const sources = [{ kind: "thread", threadId }];
        const triggerId = await create({ precheck: { sources } });

        await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));
        // The form sends the stored option back with every save.
        await as().mutation(updateTrigger as never, { name: "Renamed", precheck: { sources }, triggerId } as never);

        const renamed = await readTrigger(triggerId);

        expect(renamed.name).toBe("Renamed");
        expect(renamed.precheck.sources).toEqual(sources);
        await expect(
            as().mutation(updateTrigger as never, { precheck: { sources: [...sources, { kind: "thread", threadId: "no-such-thread" }] }, triggerId } as never),
        ).rejects.toThrow("Thread not found");
    });

    it("cannot be switched on for a webhook by an edit", async () => {
        const triggerId = await insertTrigger({ type: "webhook" });

        await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never)).rejects.toThrow("scheduled routine");
    });

    it("lets one claim take the cursors, refuses a second, and releases them on a commit", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });
        const key = sourceKey(PAGE);

        expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        expect(await run(claimPrecheck, { startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);
        const row3 = await readTrigger(triggerId);

        expect(row3.precheckState.inFlight).toEqual({ startedAt: NOW });

        await run(settlePrecheck, { commit: [{ at: NOW, hash: "h1", key }], keys: [key], startedAt: NOW, token: TOKEN, triggerId });

        const row4 = await readTrigger(triggerId);
        const committed = row4.precheckState;

        expect(committed).toEqual({ cursors: [{ at: NOW, hash: "h1", key }], rev: 1 });
        // A run that read the cursors before that commit is refused; one that read them after is not.
        expect(await run(claimPrecheck, { startedAt: NOW + 2, token: TOKEN, triggerId })).toBe(false);
        expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 2, token: TOKEN, triggerId })).toBe(true);
    });

    it("is told again by the run that made it: a claim whose answer was lost does not block that run", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });

        expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        // The same run asks again (its first answer never arrived): the hold is its own.
        expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        const held = await readTrigger(triggerId);

        expect(held.precheckState.inFlight).toEqual({ startedAt: NOW });
        // Another run is still refused.
        expect(await run(claimPrecheck, { startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);
    });

    it("refuses a second execution that started in the same millisecond: the start is not who holds the cursors", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });
        const key = sourceKey(PAGE);

        expect(await run(claimPrecheck, { startedAt: NOW, token: "run-a", triggerId })).toBe(true);
        expect(await run(claimPrecheck, { startedAt: NOW, token: "run-b", triggerId })).toBe(false);

        // The other execution cannot settle the hold it was refused, nor lose the first one its own.
        await run(settlePrecheck, { commit: [{ at: NOW, hash: "b", key }], keys: [key], startedAt: NOW, token: "run-b", triggerId });

        const held = await readTrigger(triggerId);

        expect(held.precheckState).toEqual({ cursors: [], inFlight: { startedAt: NOW } });
        expect(held.precheckHolder).toBe("run-a");

        await run(settlePrecheck, { commit: [{ at: NOW, hash: "a", key }], keys: [key], startedAt: NOW, token: "run-a", triggerId });

        const settled = await readTrigger(triggerId);

        expect(settled.precheckState).toEqual({ cursors: [{ at: NOW, hash: "a", key }], rev: 1 });
        expect(settled.precheckHolder).toBeUndefined();
    });

    it("refuses an edit's old verdict when the edit only changed the bot", async () => {
        const triggerId = await create({ precheck: { model: true, sources: [PAGE] } });
        const key = sourceKey(PAGE);

        expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        // The owner clears the bot while the model is judging: the verdict was about the instructions it had.
        await harness.run(async (ctx: any) => await patchRow(ctx.db, "triggers", await ctx.db.get("triggers", triggerId), { botId: "bot-a" }));
        await as().mutation(updateTrigger as never, { botId: null, triggerId } as never);

        const accepted = await run(settlePrecheck, {
            expectedRev: 0,
            judged: [{ key, signature: "page:old" }],
            keys: [key],
            startedAt: NOW,
            token: TOKEN,
            triggerId,
        });
        const row = await readTrigger(triggerId);

        expect(accepted).toBe(false);
        expect(row.precheckState).toEqual({ cursors: [], rev: 1 });
    });

    describe("a completed run that could not save its cursors", () => {
        it("writes the plain reason, leaves the hold and the cursors alone, and keeps a reason already shown", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
            await run(recordPrecheckSettleFailure, { triggerId });

            const row = await readTrigger(triggerId);

            expect(row.lastError).toBe(SETTLE_LOST_REASON);
            expect(row.precheckState).toEqual({ cursors: [], inFlight: { startedAt: NOW } });

            await harness.run(async (ctx: any) => await patchRow(ctx.db, "triggers", await ctx.db.get("triggers", triggerId), { lastError: "Model down" }));
            await run(recordPrecheckSettleFailure, { triggerId });

            const kept = await readTrigger(triggerId);

            expect(kept.lastError).toBe("Model down");
        });

        it("is cleared by the next run that completes", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            await run(recordPrecheckSettleFailure, { triggerId });

            const failed = await readTrigger(triggerId);

            expect(failed.lastError).toBe(SETTLE_LOST_REASON);

            await run(updateTriggerStats, { triggerId });

            const cleared = await readTrigger(triggerId);

            expect(cleared.lastError).toBeUndefined();
        });

        it("writes nothing on a routine that does not check first", async () => {
            const triggerId = await create({});

            await run(recordPrecheckSettleFailure, { triggerId });

            const row = await readTrigger(triggerId);

            expect(row.lastError).toBeUndefined();
        });
    });

    it("moves no cursor when the run that held them did not complete", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });
        const key = sourceKey(PAGE);

        await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
        await run(settlePrecheck, { keys: [key], startedAt: NOW, token: TOKEN, triggerId });

        const row5 = await readTrigger(triggerId);

        expect(row5.precheckState).toEqual({ cursors: [] });
        // A settle that no longer holds the claim (replaced after the horizon) changes nothing.
        await run(claimPrecheck, { startedAt: NOW + 1, token: TOKEN, triggerId });
        await run(settlePrecheck, { commit: [{ at: 1, hash: "late", key }], keys: [key], startedAt: NOW, token: TOKEN, triggerId });

        const row6 = await readTrigger(triggerId);

        expect(row6.precheckState.cursors).toEqual([]);
    });

    it("moves a thread cursor past rows with no reply only while no run holds the cursors", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });
        const first = { at: NOW, key: "thread:t", lastOrder: 4, lastStepOrder: 0 };
        const cursor = { ...first, lastOrder: 9 };

        // A thread cursor exists once a run that was given the thread has committed it.
        await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
        await run(settlePrecheck, { commit: [first], keys: ["thread:t"], startedAt: NOW, token: TOKEN, triggerId });
        await run(advancePrecheck, { cursors: [cursor], expectedRev: 1, keys: ["thread:t"], triggerId });

        const row7 = await readTrigger(triggerId);

        expect(row7.precheckState).toEqual({ cursors: [cursor], rev: 1 });

        await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 1, token: TOKEN, triggerId });
        await run(advancePrecheck, { cursors: [{ ...cursor, lastOrder: 50 }], expectedRev: 1, keys: ["thread:t"], triggerId });

        const row8 = await readTrigger(triggerId);

        expect(row8.precheckState.cursors).toEqual([cursor]);
    });

    it("charges the model gate against a daily cap, then refuses", async () => {
        const charge = async (identifier: string): Promise<boolean> => {
            const charged = (await run(applyRateLimit, { identifier, key: PRECHECK_MODEL_LIMIT })) as { ok: boolean };

            return charged.ok;
        };
        const results: boolean[] = [];

        for (let call = 0; call < 51; call += 1) {
            results.push(await charge("user-a"));
        }

        expect(results.slice(0, 50).every(Boolean)).toBe(true);
        expect(results[50]).toBe(false);
        // The cap is per person.
        expect(await charge("user-b")).toBe(true);
    });

    it("exports no quoted text for a run of a routine that checked a thread, as for a thread watcher, and keeps it for one that checked a page", async () => {
        const threadId = (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }))) as string;
        const quoting = await create({ name: "Thread", precheck: { sources: [{ kind: "thread", threadId }] } });
        const plain = await create({ name: "Page", precheck: { sources: [PAGE] } });
        const exportedRuns = async (triggerId: string, quotesThread: boolean): Promise<{ payload: string | null; prompt: string | null; status: string }[]> =>
            (await harness.run(async (ctx: any) => {
                await ctx.db.insert("triggerExecutions", {
                    payload: "a reply, quoted",
                    prompt: "a reply, quoted",
                    quotesThread,
                    startedAt: 5,
                    status: "completed",
                    triggerId,
                });

                const exported = await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" });

                return exported.runs;
            })) as { payload: string | null; prompt: string | null; status: string }[];

        const [threadRun] = await exportedRuns(quoting, true);
        const [pageRun] = await exportedRuns(plain, false);

        expect(threadRun).toMatchObject({ payload: null, prompt: null, status: "completed" });
        expect(pageRun).toMatchObject({ payload: "a reply, quoted", prompt: "a reply, quoted", status: "completed" });
    });

    describe("what a run quoted", () => {
        const insertRun = async (triggerId: string, extra: Record<string, unknown>): Promise<void> => {
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("triggerExecutions", {
                        payload: "a reply, quoted",
                        prompt: "a reply, quoted",
                        startedAt: 5,
                        status: "completed",
                        triggerId,
                        ...extra,
                    }),
            );
        };
        const exportedRun = async (triggerId: string): Promise<{ payload: string | null; prompt: string | null }> => {
            const exported = (await harness.run(async (ctx: any) => await ctx.runQuery(collectTriggerRunsForExport, { triggerId, userId: "user-a" }))) as {
                runs: { payload: string | null; prompt: string | null }[];
            };

            return exported.runs[0] as { payload: string | null; prompt: string | null };
        };

        it("is blanked in the export by what that run read, even after the thread source was removed and access was revoked", async () => {
            const threadId = (await harness.run(
                async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }),
            )) as string;
            const triggerId = await create({ precheck: { sources: [{ kind: "thread", threadId }] } });

            await insertRun(triggerId, { quotesThread: true });
            // The owner swaps the thread for a page: nothing in the routine's sources says the old runs quoted a thread any more.
            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never);

            const swapped = await readTrigger(triggerId);

            expect(swapped.precheck.sources).toEqual([{ kind: "page", url: PAGE.url }]);
            expect(await exportedRun(triggerId)).toMatchObject({ payload: null, prompt: null });
        });

        it("is kept in the export for a run that read no thread, even while the routine now checks one", async () => {
            const threadId = (await harness.run(
                async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }),
            )) as string;
            const triggerId = await create({ precheck: { sources: [{ kind: "thread", threadId }] } });

            await insertRun(triggerId, { quotesThread: false });

            expect(await exportedRun(triggerId)).toMatchObject({ payload: "a reply, quoted", prompt: "a reply, quoted" });
        });

        it("leaves a run that did not say alone when a thread is added to the routine later: older exports are not blanked", async () => {
            const threadId = (await harness.run(
                async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "T", userId: "user-a" }),
            )) as string;
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            await insertRun(triggerId, {});
            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE, { kind: "thread", threadId }] }, triggerId } as never);

            expect(await exportedRun(triggerId)).toMatchObject({ payload: "a reply, quoted", prompt: "a reply, quoted" });
        });

        it("falls back to the watched thread for an event watcher's run, which records none", async () => {
            const triggerId = await create({});

            await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { eventSource: { kind: "thread", threadId: "t-watched" } }));
            await insertRun(triggerId, {});

            expect(await exportedRun(triggerId)).toMatchObject({ payload: null, prompt: null });
        });

        it("is recorded when the prompt is saved, and only with a prompt", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });
            const make = async (): Promise<string> =>
                (await harness.run(async (ctx: any) => await ctx.db.insert("triggerExecutions", { startedAt: 5, status: "running", triggerId }))) as string;
            const first = await make();
            const second = await make();

            await run(updateExecution, { executionId: first, prompt: "p", quotesThread: true, status: "completed" });
            await run(updateExecution, { executionId: second, quotesThread: true, status: "failed" });

            const rows = (await harness.run(async (ctx: any) => await ctx.db.query("triggerExecutions").collect())) as {
                _id: string;
                quotesThread?: boolean;
            }[];

            expect(rows.find((row) => row._id === first)?.quotesThread).toBe(true);
            expect(rows.find((row) => row._id === second)?.quotesThread).toBeUndefined();
        });
    });

    describe("what the model gate judged", () => {
        const key = sourceKey(PAGE);
        const judgedRoutine = async (): Promise<string> => {
            const triggerId = await create({ inputTemplate: "Pay the invoices", precheck: { model: true, sources: [PAGE] }, systemPrompt: "Be brief" });

            await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
            await run(settlePrecheck, { commit: [{ at: NOW, hash: "h1", key }], keys: [key], startedAt: NOW, token: TOKEN, triggerId });
            await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 1, token: TOKEN, triggerId });
            await run(settlePrecheck, { expectedRev: 1, judged: [{ key, signature: "page:h2" }], keys: [key], startedAt: NOW + 1, token: TOKEN, triggerId });

            return triggerId;
        };
        const judgedOf = async (triggerId: string): Promise<unknown> => {
            const row = await readTrigger(triggerId);

            return row.precheckState.cursors[0].judged;
        };

        it("is remembered across an edit that leaves the routine as it is", async () => {
            const triggerId = await judgedRoutine();

            expect(await judgedOf(triggerId)).toBe("page:h2");

            await as().mutation(updateTrigger as never, { name: "Renamed", systemPrompt: "Be brief", triggerId } as never);

            expect(await judgedOf(triggerId)).toBe("page:h2");
        });

        it.each([
            ["the system prompt", { systemPrompt: "Be thorough" }],
            ["the input", { inputTemplate: "Pay only the overdue invoices" }],
            ["the sources", { precheck: { model: true, sources: [{ ...PAGE, selector: "#list" }] } }],
            ["the model switch", { precheck: { sources: [PAGE] } }],
            ["the model", { model: "another-model" }],
        ])("is forgotten when %s changes, so the next slot judges again", async (label, edit) => {
            const triggerId = await judgedRoutine();

            await as().mutation(updateTrigger as never, { ...edit, triggerId } as never);

            const row = await readTrigger(triggerId);

            expect(row.precheckState.cursors.every((cursor: { judged?: string }) => cursor.judged === undefined)).toBe(true);
            // The cursors of sources the routine still has stay: only the verdicts go, and the revision moves so a check underway cannot restore one.
            expect(row.precheckState.cursors).toHaveLength(label === "the sources" ? 0 : 1);
            expect(row.precheckState.rev).toBe(2);
        });

        it("is kept by a save that changes nothing, in the shape the form sends it", async () => {
            const triggerId = await judgedRoutine();

            await as().mutation(
                updateTrigger as never,
                {
                    botComputer: false,
                    botId: null,
                    cronExpression: "0 9 * * 1",
                    inputTemplate: "Pay the invoices",
                    model: "m",
                    name: "Weekly",
                    precheck: { model: true, sources: [PAGE] },
                    quietWhenEmpty: false,
                    systemPrompt: "Be brief",
                    triggerId,
                } as never,
            );

            const row = await readTrigger(triggerId);

            expect(row.precheckState.cursors[0].judged).toBe("page:h2");
            expect(row.precheckState.rev).toBe(1);
        });
    });

    describe("a thread source that stays unreadable", () => {
        const insertThread = async (extra: Record<string, unknown> = {}, userId = "user-a"): Promise<string> =>
            (await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", title: "Private plans", userId, ...extra }))) as string;
        // The real scan, as a scheduled check reaches it: the grant lookup, then the owner's access check.
        const actionContext = {
            runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
        };
        const portsFor = (triggerId: string): PrecheckPorts => {
            return {
                advance: async () => undefined,
                chargeModel: async () => true,
                check: eventCheckContextFor(actionContext as never, "user-a", NOW),
                claim: async ({ expectedRev, startedAt }) => (await run(claimPrecheck, { expectedRev, startedAt, token: TOKEN, triggerId })) as boolean,
                judge: async () => {
                    return {};
                },
                reportReadability: async (args) => {
                    await run(recordPrecheckReadability, { ...args, triggerId });
                },
                settleSkip: async () => true,
            };
        };
        /** One scheduled slot: look at the sources and, when the routine runs, let go of what it holds without committing. */
        // Each slot is observed one slot later than the one before: the report of a slot carries when it looked.
        let clock = 0;
        const slot = async (triggerId: string) => {
            const row = await readTrigger(triggerId);

            clock += 60_000;

            const decision = await precheckRun(portsFor(triggerId), row, "Triage replies", NOW + clock);

            if (decision.run && decision.claim) {
                await run(settlePrecheck, {
                    expectedRev: decision.claim.rev,
                    keys: decision.claim.keys,
                    startedAt: decision.claim.startedAt,
                    token: TOKEN,
                    triggerId,
                });
            }

            return decision;
        };
        const notices = async (): Promise<{ body?: string; title: string }[]> =>
            (await harness.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as { body?: string; title: string }[];
        const counterOf = async (triggerId: string): Promise<number | undefined> => {
            const row = await readTrigger(triggerId);

            return row.precheckUnreadable?.find((entry: { key: string }) => entry.key.startsWith("thread:"))?.slots;
        };
        const watching = async (threadId: string): Promise<string> => await create({ name: "Triage", precheck: { sources: [{ kind: "thread", threadId }] } });
        // A chat is locked, or unlocked again, after the routine saved it (the save only sees the grant).
        const setLocked = async (threadId: string, locked: boolean): Promise<void> => {
            await harness.run(async (ctx: any) => {
                const row = await ctx.db.get("threads", threadId);

                await (locked ? ctx.db.patch("threads", threadId, { lockedAt: 1 }) : patchRow(ctx.db, "threads", row, { lockedAt: undefined }));
            });
        };
        const shareWithOwner = async (threadId: string): Promise<string> =>
            (await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("threadAccess", {
                        grantedAt: 1,
                        grantedBy: "user-b",
                        ownerId: "user-b",
                        permission: "read",
                        threadId,
                        userId: "user-a",
                    }),
            )) as string;

        beforeEach(() => {
            vi.spyOn(console, "warn").mockImplementation(() => undefined);
        });

        it("tells the owner once after three slots in a row for a page that stays gone too, and a transient failure counts for nothing", async () => {
            const triggerId = await create({ name: "Prices", precheck: { sources: [PAGE] } });
            const key = sourceKey(PAGE);

            for (let count = 1; count <= PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await run(recordPrecheckReadability, { at: NOW + count * 100, readable: [], triggerId, unreadable: [key] });
            }

            const row = await readTrigger(triggerId);
            const sent = await notices();

            expect(row.lastError).toBe(UNREADABLE_SOURCE_REASON);
            expect(sent).toHaveLength(1);
            expect(sent[0]?.title).toBe("Prices");
            // The page answering again ends the streak and the reason.
            await run(recordPrecheckReadability, { at: NOW + 1000, readable: [key], triggerId, unreadable: [] });

            const healed = await readTrigger(triggerId);

            expect(healed.precheckUnreadable).toBeUndefined();
            expect(healed.lastError).toBeUndefined();
        });

        it("notifies the owner once after three slots in a row, for a thread that was deleted", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            // Switched on, as a routine that is watched for is: a pause would be a change of this.
            await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId } as never);
            await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));

            for (let count = 1; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                const decision = await slot(triggerId);

                // Never a skip, and never a pause: the routine still runs, told one source could not be read.
                expect(decision.run).toBe(true);
                expect(await notices()).toHaveLength(0);
            }

            const atLimit = await slot(triggerId);
            const sent = await notices();
            const row = await readTrigger(triggerId);

            expect(atLimit.run).toBe(true);
            expect(sent).toHaveLength(1);
            expect(sent[0]?.title).toBe("Triage");
            expect(row.lastError).toBe(UNREADABLE_SOURCE_REASON);
            expect(row.enabled).toBe(true);
            expect(row.precheck).toBeDefined();

            // Slots four and five add no notice.
            await slot(triggerId);
            await slot(triggerId);

            expect(await notices()).toHaveLength(1);
            expect(await counterOf(triggerId)).toBe(PRECHECK_UNREADABLE_SLOTS);
        });

        it("counts a thread locked after it was saved as unreadable, through the real scan", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await setLocked(threadId, true);

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            expect(await notices()).toHaveLength(1);
        });

        it("counts a thread that is no longer shared with the owner as unreadable, through the real scan", async () => {
            const threadId = await insertThread({}, "user-b");
            const grantId = await shareWithOwner(threadId);
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.delete("threadAccess", grantId));

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            expect(await notices()).toHaveLength(1);
        });

        it("says nothing about the thread: the notice and the recorded reason carry the routine's name and a plain reason only", async () => {
            const threadId = await insertThread({ title: "Layoff plans, do not share" });
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            const [notice] = await notices();
            const row = await readTrigger(triggerId);
            const text = JSON.stringify([notice, row.lastError]);

            expect(text).not.toContain("Layoff plans");
            expect(text).not.toContain(threadId);
        });

        it("ignores a failure reported after a newer success: an older slot cannot recreate a streak, or send a false notice", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);
            const key = `thread:${threadId}`;

            // The newer slot read the thread; the older one, which overlapped it, reports its failures afterwards, three of them.
            await run(recordPrecheckReadability, { at: NOW + 200, readable: [key], triggerId, unreadable: [] });

            for (const at of [NOW + 100, NOW + 110, NOW + 120]) {
                await run(recordPrecheckReadability, { at, readable: [], triggerId, unreadable: [key] });
            }

            expect(await counterOf(triggerId)).toBeUndefined();
            expect(await notices()).toHaveLength(0);
        });

        it("ignores a success reported after a newer failure: an older slot cannot erase it", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);
            const key = `thread:${threadId}`;

            await run(recordPrecheckReadability, { at: NOW + 100, readable: [], triggerId, unreadable: [key] });
            await run(recordPrecheckReadability, { at: NOW + 200, readable: [], triggerId, unreadable: [key] });
            // An older slot read it, and says so late.
            await run(recordPrecheckReadability, { at: NOW + 150, readable: [key], triggerId, unreadable: [] });

            expect(await counterOf(triggerId)).toBe(2);

            // In order, the third failure is still the one that tells the owner.
            await run(recordPrecheckReadability, { at: NOW + 300, readable: [], triggerId, unreadable: [key] });

            expect(await notices()).toHaveLength(1);
        });

        it("starts over after a readable look, and tells the owner again about a second episode", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await setLocked(threadId, true);
            await slot(triggerId);
            await slot(triggerId);

            expect(await counterOf(triggerId)).toBe(2);

            // The thread is readable again: the first slot that sees it clears the count, even though nothing is new to report.
            await setLocked(threadId, false);
            await slot(triggerId);

            expect(await counterOf(triggerId)).toBeUndefined();
            expect(await notices()).toHaveLength(0);

            await setLocked(threadId, true);

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            expect(await notices()).toHaveLength(1);

            await setLocked(threadId, false);
            await slot(triggerId);
            // The second episode begins later: a notice is told apart from the first by when its episode began.
            vi.setSystemTime(NOW + 3_600_000);
            await setLocked(threadId, true);

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            expect(await notices()).toHaveLength(2);
        });

        it("keeps the recorded reason through a completed run while the thread is unreadable, and clears it once it reads again", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await setLocked(threadId, true);

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            // Every completed run, a manual one included, writes its stats: the standing reason survives them.
            await record({ lastTriggeredAt: 20, triggerId });

            const standing = await readTrigger(triggerId);

            expect(standing.lastError).toBe(UNREADABLE_SOURCE_REASON);

            await setLocked(threadId, false);
            // A slot that reads it and finds nothing new is a skip, which writes no stats: the reason goes with the count.
            await slot(triggerId);

            const cleared = await readTrigger(triggerId);

            expect(cleared.lastError).toBeUndefined();
        });

        it("never clears an error that is something else", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { lastError: "The model is no longer available" }));
            await slot(triggerId);
            await slot(triggerId);

            const row = await readTrigger(triggerId);

            expect(row.lastError).toBe("The model is no longer available");
        });

        it("does not replace an error that is already shown when the limit is reached, and still tells the owner", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { lastError: "The model is no longer available" }));
            await setLocked(threadId, true);

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            const row = await readTrigger(triggerId);

            expect(row.lastError).toBe("The model is no longer available");
            expect(await notices()).toHaveLength(1);
        });

        it("drops a thread's text at the point of use when the thread has been locked since the look, and keeps it while it is readable", async () => {
            const threadId = await insertThread();
            const parts = [
                { key: `thread:${threadId}`, text: "A reply: please approve the plan", threadId },
                { key: "page:p", text: "The page: invoice 2" },
            ];
            const check = eventCheckContextFor(actionContext as never, "user-a", NOW);

            const readable = await reviewPrecheckInput(check, parts, false);

            expect(readable.droppedKeys).toEqual([]);
            expect(readable.input).toContain("please approve the plan");

            await setLocked(threadId, true);

            const locked = await reviewPrecheckInput(check, parts, false);

            expect(locked.droppedKeys).toEqual([`thread:${threadId}`]);
            expect(locked.input).not.toContain("please approve the plan");
            expect(locked.input).toContain("invoice 2");
            expect(locked.input).toContain("could not be read");
        });

        it("starts over when the source is edited: a different thread has no count, and the old reason goes", async () => {
            const gone = await insertThread();
            const triggerId = await watching(gone);

            await harness.run(async (ctx: any) => await ctx.db.delete("threads", gone));

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            const before = await readTrigger(triggerId);

            expect(before.lastError).toBe(UNREADABLE_SOURCE_REASON);

            const other = await insertThread();

            await as().mutation(updateTrigger as never, { precheck: { sources: [{ kind: "thread", threadId: other }] }, triggerId } as never);

            const row = await readTrigger(triggerId);

            expect(row.precheckUnreadable).toBeUndefined();
            expect(row.lastError).toBeUndefined();
        });

        it("is dropped with the check, and with it the reason", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));

            for (let count = 0; count < PRECHECK_UNREADABLE_SLOTS; count += 1) {
                await slot(triggerId);
            }

            await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);

            const row = await readTrigger(triggerId);

            expect(row.precheckState).toEqual({ cursors: [], rev: 1 });
            expect(row.precheckUnreadable).toBeUndefined();
            expect(row.lastError).toBeUndefined();
        });

        it("does not touch the revision or the claim, so a run that read the routine earlier still claims", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await harness.run(async (ctx: any) => await ctx.db.delete("threads", threadId));
            await run(recordPrecheckReadability, { at: NOW, readable: [], triggerId, unreadable: [`thread:${threadId}`] });

            const row = await readTrigger(triggerId);

            // What was seen is kept beside the cursors: they, their revision and the claim are as they were.
            expect(row.precheckState).toBeUndefined();
            expect(row.precheckUnreadable).toHaveLength(1);
            expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        });

        it("counts only the sources the routine still has, whatever the caller names", async () => {
            const threadId = await insertThread();
            const triggerId = await watching(threadId);

            await run(recordPrecheckReadability, { at: NOW, readable: [], triggerId, unreadable: ["thread:not-a-source", sourceKey(PAGE)] });

            const untouched = await readTrigger(triggerId);

            expect(untouched.precheckUnreadable).toBeUndefined();

            await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);
            await run(recordPrecheckReadability, { at: NOW, readable: [], triggerId, unreadable: [`thread:${threadId}`] });

            const removed = await readTrigger(triggerId);

            expect(removed.precheckUnreadable).toBeUndefined();
        });
    });

    describe("an edit while a check is underway", () => {
        const key = sourceKey(PAGE);

        it("keeps the claim, so the next slot still cannot deliver the same change, and the run's verdict is not recorded", async () => {
            const triggerId = await create({ inputTemplate: "Pay the invoices", precheck: { model: true, sources: [PAGE] }, systemPrompt: "Be brief" });

            expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(true);

            await as().mutation(updateTrigger as never, { systemPrompt: "Be thorough", triggerId } as never);

            const editedRow = await readTrigger(triggerId);
            const edited = editedRow.precheckState;

            expect(edited.rev).toBe(1);
            expect(edited.inFlight).toEqual({ startedAt: NOW });
            // The run underway still holds the cursors: no other run takes them, before or after the edit's revision.
            expect(await run(claimPrecheck, { startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);
            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);

            // It settles against the revision it claimed: its verdict and its commit are dropped, the claim is let go, and it is told so.
            const accepted = await run(settlePrecheck, {
                commit: [{ at: NOW, hash: "old", key }],
                expectedRev: 0,
                judged: [{ key, signature: "page:old" }],
                keys: [key],
                startedAt: NOW,
                token: TOKEN,
                triggerId,
            });

            const settledRow = await readTrigger(triggerId);
            const settled = settledRow.precheckState;

            expect(accepted).toBe(false);
            expect(settled).toEqual({ cursors: [], rev: 1 });
            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 2, token: TOKEN, triggerId })).toBe(true);
            // The run that holds it now, settling against the revision it claimed, is accepted.
            expect(
                await run(settlePrecheck, {
                    expectedRev: 1,
                    judged: [{ key, signature: "page:new" }],
                    keys: [key],
                    startedAt: NOW + 2,
                    token: TOKEN,
                    triggerId,
                }),
            ).toBe(true);
        });

        it("is not undone by a run that read the routine before its first cursor existed", async () => {
            const triggerId = await create({ precheck: { model: true, sources: [PAGE] }, systemPrompt: "Be brief" });
            const created = await readTrigger(triggerId);

            // Nothing has been checked yet: there is no state, so no revision to compare.
            expect(created.precheckState).toBeUndefined();

            await as().mutation(updateTrigger as never, { systemPrompt: "Be thorough", triggerId } as never);

            const edited = await readTrigger(triggerId);

            expect(edited.precheckState).toEqual({ cursors: [], rev: 1 });
            // The run that read the routine before the edit asks for the revision it saw (none): refused.
            expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(false);
            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        });

        it("is not claimed once the check was removed, and a later re-add starts at a revision the old run does not match", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);

            expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(false);

            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never);

            // Removed (revision 1), then added again (revision 2): a run that read it before either is refused.
            expect(await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId })).toBe(false);
            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW, token: TOKEN, triggerId })).toBe(false);
            expect(await run(claimPrecheck, { expectedRev: 2, startedAt: NOW, token: TOKEN, triggerId })).toBe(true);
        });

        it("cannot be claimed by a slot that read the routine before the check was cleared and added again", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
            await run(settlePrecheck, {
                commit: [{ at: NOW, hash: "h1", key: sourceKey(PAGE) }],
                expectedRev: 0,
                keys: [sourceKey(PAGE)],
                startedAt: NOW,
                token: TOKEN,
                triggerId,
            });

            // A slot reads the routine at revision 1; the owner clears the check and adds one for another page.
            await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);
            await as().mutation(updateTrigger as never, { precheck: { sources: [{ kind: "page", url: "https://example.com/other" }] }, triggerId } as never);

            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);
        });

        it("refuses a run that read the routine before the edit", async () => {
            const triggerId = await create({ precheck: { model: true, sources: [PAGE] }, systemPrompt: "Be brief" });

            await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
            await run(settlePrecheck, { commit: [{ at: NOW, hash: "h1", key }], expectedRev: 0, keys: [key], startedAt: NOW, token: TOKEN, triggerId });
            await as().mutation(updateTrigger as never, { systemPrompt: "Be thorough", triggerId } as never);

            expect(await run(claimPrecheck, { expectedRev: 1, startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(false);
            expect(await run(claimPrecheck, { expectedRev: 2, startedAt: NOW + 1, token: TOKEN, triggerId })).toBe(true);
        });
    });

    describe("and the cap on what is switched on", () => {
        const insertWatching = async (overrides: Record<string, unknown>): Promise<string> =>
            await insertTrigger({ enabled: true, userId: "user-a", ...(overrides.precheck !== undefined && { checksFirst: true }), ...overrides });

        it("counts the routines that check first however many ordinary schedules come before them", async () => {
            for (let count = 0; count < 201; count += 1) {
                await insertWatching({});
            }

            for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS; count += 1) {
                await insertWatching({ precheck: { sources: [PAGE] } });
            }

            const eleventh = await insertTrigger({ checksFirst: true, precheck: { sources: [PAGE] } });

            await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId: eleventh } as never)).rejects.toThrow("switched on at a time");

            const running = await insertWatching({});

            await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId: running } as never)).rejects.toThrow(
                "switched on at a time",
            );
        });

        it("keeps the marker the count reads in step with the option: set on create, cleared by null, left by an edit that omits it", async () => {
            const triggerId = await create({ precheck: { sources: [PAGE] } });

            const createdRow = await readTrigger(triggerId);

            expect(createdRow.checksFirst).toBe(true);

            await as().mutation(updateTrigger as never, { name: "Renamed", triggerId } as never);

            const kept = await readTrigger(triggerId);

            expect(kept.checksFirst).toBe(true);
            expect(kept.precheck).toBeDefined();

            await as().mutation(updateTrigger as never, { precheck: null, triggerId } as never);

            const cleared = await readTrigger(triggerId);

            expect(cleared.checksFirst).toBeUndefined();
            expect(cleared.precheck).toBeUndefined();

            await as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId } as never);

            const restoredRow = await readTrigger(triggerId);

            expect(restoredRow.checksFirst).toBe(true);
        });

        it("refuses switching on an eleventh routine that checks first", async () => {
            for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS; count += 1) {
                await insertWatching({ precheck: { sources: [PAGE] } });
            }

            const eleventh = await insertTrigger({ precheck: { sources: [PAGE] } });

            await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId: eleventh } as never)).rejects.toThrow("switched on at a time");
            const row = await readTrigger(eleventh);

            expect(row.enabled).toBe(false);
        });

        it("counts event triggers and routines that check first together", async () => {
            for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS - 1; count += 1) {
                await insertWatching({ cronExpression: undefined, eventSource: PAGE, name: "Watch", type: "event" });
            }

            await insertWatching({ precheck: { sources: [PAGE] } });

            const next = await insertTrigger({ precheck: { sources: [PAGE] } });

            await expect(as().mutation(setTriggerEnabled as never, { enabled: true, triggerId: next } as never)).rejects.toThrow("switched on at a time");
        });

        it("does not count a routine that does not check first, and does not stop switching one on", async () => {
            for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS; count += 1) {
                await insertWatching({});
            }

            const plain = await insertTrigger();

            await as().mutation(setTriggerEnabled as never, { enabled: true, triggerId: plain } as never);

            const row = await readTrigger(plain);

            expect(row.enabled).toBe(true);
        });

        it("refuses adding the check to a routine that is switched on once the cap is full", async () => {
            for (let count = 0; count < MAX_ACTIVE_EVENT_WATCHERS; count += 1) {
                await insertWatching({ precheck: { sources: [PAGE] } });
            }

            const running = await insertWatching({});

            await expect(as().mutation(updateTrigger as never, { precheck: { sources: [PAGE] }, triggerId: running } as never)).rejects.toThrow(
                "switched on at a time",
            );
        });
    });

    it("is erased with the trigger", async () => {
        const triggerId = await create({ precheck: { sources: [PAGE] } });

        await run(claimPrecheck, { startedAt: NOW, token: TOKEN, triggerId });
        await as().mutation(deleteTrigger as never, { triggerId } as never);

        expect(await readTrigger(triggerId)).toBeNull();
    });
});

describe("a mail watcher's account", () => {
    const as = () => signedIn(harness, "user-a");
    const create = async (eventSource: unknown): Promise<string> => {
        const created = (await as().mutation(createTrigger as never, { eventSource, model: "m", name: "Mail", type: "event" } as never)) as {
            triggerId: string;
        };

        return created.triggerId;
    };
    const connect = async (slug: string, overrides: Record<string, unknown> = {}): Promise<string> =>
        (await harness.run(async (ctx: any) => {
            const seed = CONNECTOR_CATALOG.find((entry) => entry.slug === slug)!;
            const definition =
                (await ctx.db.connectorDefinitions.findFirst({ where: { slug } })) ??
                (await ctx.db.get("connectorDefinitions", await ctx.db.insert("connectorDefinitions", seed)));

            return await ctx.db.insert("userConnectors", {
                connectedAt: 1,
                connectorDefinitionId: definition._id,
                scopes: [],
                status: "connected",
                userId: "user-a",
                ...overrides,
            });
        })) as string;
    const mail = (connectionId: string) => {
        return { connectionId, kind: "connector", provider: "gmail" };
    };

    it("is saved for the caller's own connected Gmail, with the defaults filled in", async () => {
        const connectionId = await connect("gmail");

        expect(await readTrigger(await create({ ...mail(connectionId), filter: " from:client@example.com " }))).toMatchObject({
            enabled: false,
            eventSource: { connectionId, cooldownMinutes: 60, filter: "from:client@example.com", intervalMinutes: 15, kind: "connector", provider: "gmail" },
            type: "event",
        });
    });

    it.each([
        ["an account that does not exist", async () => "no-such-connection"],
        ["another person's Gmail", async () => await connect("gmail", { userId: "user-b" })],
        ["a connected account of another provider", async () => await connect("notion")],
        ["a Gmail connection that has been signed out", async () => await connect("gmail", { status: "disconnected" })],
    ])("is refused for %s", async (_name, connection) => {
        await expect(create(mail(await connection()))).rejects.toThrow("Connected Gmail account not found");
    });

    it("is refused for an account whose token lapsed with no way to renew it, though no check has marked it expired", async () => {
        const lapsed = await connect("gmail", { hasRefreshToken: false, tokenExpiresAt: 1 });

        await expect(create(mail(lapsed))).rejects.toThrow("sign-in has expired");
    });

    it("is saved for an account whose token lapsed but can be renewed, or has not lapsed", async () => {
        const renewable = await connect("gmail", { hasRefreshToken: true, tokenExpiresAt: 1 });
        const fresh = await connect("gmail", { hasRefreshToken: false, tokenExpiresAt: 4_102_444_800_000 });

        expect(await create(mail(renewable))).toBeTruthy();
        expect(await create(mail(fresh))).toBeTruthy();
    });

    it("keeps its cursor through an edit that only changes the pace", async () => {
        const connectionId = await connect("gmail");
        const triggerId = await create(mail(connectionId));

        await harness.run(async (ctx: any) => await ctx.db.patch("triggers", triggerId, { eventState: { seen: ["m1"] } }));
        await as().mutation(updateTrigger as never, { eventSource: { ...mail(connectionId), intervalMinutes: 30 }, triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ eventState: { seen: ["m1"] } });
    });

    it("never gets the bot's computer, since text from other people reaches its run", async () => {
        const connectionId = await connect("gmail");
        const triggerId = await create(mail(connectionId));

        expect(() => assertBotRoutineOptions({ botComputer: true, botId: "bot-a", quietWhenEmpty: false, type: "event" })).toThrow(
            "Only a scheduled routine can use the bot's computer",
        );
        await expect(as().mutation(updateTrigger as never, { botComputer: true, triggerId } as never)).rejects.toThrow("Only a routine with a bot");
    });
});

describe("the run log of a mail watcher", () => {
    const NOW = 1_800_000_000_000;
    const MAIL = { connectionId: "conn-1", intervalMinutes: 15, kind: "connector", provider: "gmail" };
    const EXCERPT = "From: Ada\nSubject: Contract\nExcerpt: the private figures";
    const payload = `1 new message.\n<event-data>\n${EXCERPT}\n</event-data>`;
    const executionOf = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("triggerExecutions", id));
    const run = async (triggerId: string): Promise<string> =>
        await harness.run(async (ctx: any) => {
            const executionId = (await ctx.runMutation(createExecution, { firing: NOW, payload, sensitive: true, triggerId })) as string;

            await ctx.runMutation(updateExecution, { executionId, prompt: payload, status: "completed" });

            return executionId;
        });

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("keeps no copy of the mail in the execution's payload, and clears the prompt it does keep after the retention period", async () => {
        const triggerId = await insertTrigger({ eventSource: MAIL, type: "event" });
        const executionId = await run(triggerId);

        expect(JSON.stringify(await executionOf(executionId))).toContain("Contract");
        expect(await executionOf(executionId)).not.toHaveProperty("payload");

        vi.setSystemTime(NOW + RUN_PROMPT_RETENTION_MS + 1);
        await harness.run(async (ctx: any) => await ctx.runMutation(pruneExpiredRunPrompts, {}));

        const expired = JSON.stringify(await executionOf(executionId));

        expect(expired).not.toContain("Contract");
        expect(expired).not.toContain("private figures");
    });

    it("keeps no copy of the mail even when the watcher was edited to watch something else after the run was queued", async () => {
        const triggerId = await insertTrigger({ eventSource: { kind: "page", url: "https://example.com/" }, type: "event" });
        const executionId = await run(triggerId);

        expect(await executionOf(executionId)).not.toHaveProperty("payload");
    });

    it("keeps no copy of the mail of a watcher that watches mail now even when its firing carries no mark", async () => {
        const triggerId = await insertTrigger({ eventSource: MAIL, type: "event" });
        const executionId = await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW, payload, triggerId }));

        expect(await executionOf(executionId)).not.toHaveProperty("payload");
    });

    it("writes no run for a trigger that no longer exists", async () => {
        const triggerId = await insertTrigger({ type: "event" });

        await harness.run(async (ctx: any) => await ctx.db.delete("triggers", triggerId));

        expect(await harness.run(async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW, payload: "late", triggerId }))).toBeNull();

        const rows = await harness.run(async (ctx: any) => await ctx.db.query("triggerExecutions").collect());

        expect(rows).toHaveLength(0);
    });

    it("keeps the payload of a run that is not about mail, as before", async () => {
        const triggerId = await insertTrigger({ eventSource: { kind: "page", url: "https://example.com/" }, type: "event" });
        const executionId = await harness.run(
            async (ctx: any) => await ctx.runMutation(createExecution, { firing: NOW, payload: "The page changed.", triggerId }),
        );

        expect(await executionOf(executionId)).toMatchObject({ payload: "The page changed." });
    });

    it("starts a new baseline when the account or the search it watches is edited", async () => {
        const as = signedIn(harness, "user-a");
        const connectionId = await harness.run(async (ctx: any) => {
            const seed = CONNECTOR_CATALOG.find((entry) => entry.slug === "gmail")!;
            const definition = await ctx.db.get("connectorDefinitions", await ctx.db.insert("connectorDefinitions", seed));

            return await ctx.db.insert("userConnectors", {
                connectedAt: 1,
                connectorDefinitionId: definition._id,
                scopes: [],
                status: "connected",
                userId: "user-a",
            });
        });
        const source = { connectionId, kind: "connector", provider: "gmail" };
        const triggerId = await insertTrigger({
            enabled: true,
            eventSource: source,
            eventState: { armedAt: 1, seen: ["m1"] },
            nextTriggerAt: NOW,
            type: "event",
        });

        await as.mutation(updateTrigger as never, { eventSource: { ...source, filter: "from:a@b.c" }, triggerId } as never);

        expect(await readTrigger(triggerId)).toMatchObject({ eventState: { armedAt: NOW } });
        const row = await readTrigger(triggerId);

        expect(row.eventState).not.toHaveProperty("seen");
    });
});
