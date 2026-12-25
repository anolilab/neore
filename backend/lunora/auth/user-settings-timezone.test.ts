/**
 * A change of the person's time zone moves the schedules that follow it, in the same save, against the real tables: each keeps its
 * pending wall-clock slot, runs it once, and nothing else moves.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { patchById } from "../lib/patch";
import schema from "../schema";
import { createTask, updateTask } from "../tasks/functions";
import { checkDueTasks } from "../tasks/internal";
import { createTrigger, setTriggerEnabled, updateTrigger } from "../triggers/functions";
import { collectTriggersForExport } from "../triggers/gdpr";
import { checkDueTriggers } from "../triggers/schedule";
import { initializeUserSettings, updateUserSettings } from "./functions";

const { registry, sessionFrom } = vi.hoisted(() => {
    return {
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, userId } : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const USER = "user-traveller";
// A bare identity names no sign-in to place, which creating a task refuses: this caller is an API key, which is personal.
const IDENTITY = { apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId: USER };
const DAILY = "0 9 * * *";
const BERLIN = "Europe/Berlin";
const NEW_YORK = "America/New_York";
// 11:00 in Berlin, 05:00 in New York: today's 09:00 is over in Berlin and still to come in New York.
const NOW = Date.parse("2026-12-24T10:00:00Z");

let harness: ReturnType<typeof lunoraTest>;

const call = async (procedure: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.withIdentity(IDENTITY as never).mutation(procedure as never, args as never);
const runInternal = async (reference: unknown): Promise<any> => await harness.run(async (ctx: any) => await ctx.runMutation(reference, {}));
const row = async (table: "tasks" | "triggers", id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get(table, id));
/** When a task or trigger runs next, as an ISO time. */
const nextRun = async (table: "tasks" | "triggers", id: string): Promise<string> => {
    const { nextRunAt, nextTriggerAt } = await row(table, id);

    return new Date(nextRunAt ?? nextTriggerAt).toISOString();
};
const zoneOf = async (table: "tasks" | "triggers", id: string): Promise<string | undefined> => {
    const { timezone } = await row(table, id);

    return timezone;
};

const newTask = async (fields: Record<string, unknown>): Promise<string> => {
    const { taskId } = await call(createTask, { cronExpression: DAILY, dependsOn: [], instructions: "Read the news", title: "News", ...fields });

    return taskId;
};

const newTrigger = async (fields: Record<string, unknown>, enabled = true): Promise<string> => {
    const { triggerId } = await call(createTrigger, { cronExpression: DAILY, model: "m", name: "News", type: "schedule", ...fields });

    if (enabled) {
        await call(setTriggerEnabled, { enabled: true, triggerId });
    }

    return triggerId;
};

// The trigger sweep reads the due triggers through an internal reference.
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "triggers_functions", await import("../triggers/functions"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    await call(updateUserSettings, { timezone: BERLIN });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("a schedule's time zone", () => {
    it("is UTC for a task without one, the named zone, or the person's own", async () => {
        const next = async (fields: Record<string, unknown>) => nextRun("tasks", await newTask(fields));

        expect(await next({})).toBe("2026-12-25T09:00:00.000Z");
        expect(await next({ timezone: NEW_YORK })).toBe("2026-12-24T14:00:00.000Z");
        expect(await next({ timezoneMode: "follow" })).toBe("2026-12-25T08:00:00.000Z");
    });

    it("is refused when unknown, given twice, on a task that does not repeat, or when there is no own zone to follow", async () => {
        await expect(newTask({ timezone: "Mars/Base" })).rejects.toThrow("Unknown time zone");
        await expect(newTask({ timezone: NEW_YORK, timezoneMode: "follow" })).rejects.toThrow("not both");
        await expect(newTask({ cronExpression: undefined, timezone: NEW_YORK })).rejects.toThrow("Only a task that repeats");
        await expect(newTrigger({ cronExpression: undefined, timezoneMode: "follow", type: "webhook" })).rejects.toThrow("Only a scheduled trigger");

        await call(updateUserSettings, { timezone: "" });
        await expect(newTask({ timezoneMode: "follow" })).rejects.toThrow("Set your time zone");
    });

    it("moves the next run when an edit changes it, and stays when an edit does not name it", async () => {
        const taskId = await newTask({ timezone: BERLIN });
        const edit = async (fields: Record<string, unknown>) => {
            await call(updateTask, { cronExpression: DAILY, dependsOn: [], instructions: "Read the news", taskId, title: "News", ...fields });

            return await row("tasks", taskId);
        };

        expect(await edit({ title: "Renamed" })).toMatchObject({ nextRunAt: Date.parse("2026-12-25T08:00:00Z"), timezone: BERLIN });
        expect(await edit({ timezone: NEW_YORK })).toMatchObject({ nextRunAt: Date.parse("2026-12-24T14:00:00Z"), timezone: NEW_YORK });
        expect(await edit({ timezoneMode: "follow" })).toMatchObject({ timezone: BERLIN, timezoneMode: "follow" });

        const oneOff = await edit({ cronExpression: undefined });

        expect(oneOff.timezone).toBeUndefined();
        expect(oneOff.timezoneMode).toBeUndefined();
    });
});

describe("a change of the person's time zone", () => {
    it("moves only what follows it: the pending slot keeps its wall-clock time", async () => {
        const following = await newTask({ timezoneMode: "follow" });
        const fixed = await newTask({ timezone: BERLIN });
        const utc = await newTask({});
        const trigger = await newTrigger({ timezoneMode: "follow" });
        const fixedTrigger = await newTrigger({ timezone: BERLIN });
        const { updatedAt } = await row("tasks", following);

        vi.setSystemTime(NOW + 60_000);
        await call(updateUserSettings, { timezone: NEW_YORK });

        const moved = await row("tasks", following);

        // Tomorrow 09:00 in New York: today's 09:00 ran in Berlin already.
        expect(moved).toMatchObject({ timezone: NEW_YORK, timezoneMode: "follow", updatedAt });
        expect(await nextRun("tasks", following)).toBe("2026-12-25T14:00:00.000Z");
        expect(await nextRun("triggers", trigger)).toBe("2026-12-25T14:00:00.000Z");
        expect(await nextRun("tasks", fixed)).toBe("2026-12-25T08:00:00.000Z");
        expect(await nextRun("tasks", utc)).toBe("2026-12-25T09:00:00.000Z");
        expect(await nextRun("triggers", fixedTrigger)).toBe("2026-12-25T08:00:00.000Z");
    });

    it("runs a slot the flight skipped once, then goes on in the new zone", async () => {
        await call(updateUserSettings, { timezone: NEW_YORK });

        const taskId = await newTask({ timezoneMode: "follow" });

        // 08:00 in New York is 14:00 in Berlin, where today's 09:00 is over.
        vi.setSystemTime(Date.parse("2026-12-24T13:00:00Z"));
        await call(updateUserSettings, { timezone: BERLIN });
        await runInternal(checkDueTasks);

        const started = await row("tasks", taskId);

        expect(started.status).toBe("queued");
        expect(await nextRun("tasks", taskId)).toBe("2026-12-25T08:00:00.000Z");
    });

    it("runs a slot that is due when the zone changes once, and never the same wall-clock time again in the new zone", async () => {
        const triggerId = await newTrigger({ timezoneMode: "follow" });
        const taskId = await newTask({ timezoneMode: "follow" });

        // 09:00 on the 25th in Berlin, 03:00 in New York: the sweep has not served it yet.
        vi.setSystemTime(Date.parse("2026-12-25T08:00:20Z"));
        await call(updateUserSettings, { timezone: NEW_YORK });

        expect(await row("tasks", taskId)).toMatchObject({ nextRunAt: Date.parse("2026-12-25T08:00:00Z"), timezone: BERLIN });

        await runInternal(checkDueTasks);
        await runInternal(checkDueTriggers);

        expect(await row("tasks", taskId)).toMatchObject({ nextRunAt: Date.parse("2026-12-26T14:00:00Z"), status: "queued", timezone: NEW_YORK });
        expect(await row("triggers", triggerId)).toMatchObject({ nextTriggerAt: Date.parse("2026-12-26T14:00:00Z"), timezone: NEW_YORK });
    });

    it("moves a trigger that is off too, so switching it on arms the new zone", async () => {
        const triggerId = await newTrigger({ timezoneMode: "follow" });

        await call(setTriggerEnabled, { enabled: false, triggerId });
        await call(updateUserSettings, { timezone: NEW_YORK });
        await call(setTriggerEnabled, { enabled: true, triggerId });

        expect(await nextRun("triggers", triggerId)).toBe("2026-12-24T14:00:00.000Z");
    });

    it("arms an edited schedule in the new zone, also while its old slot still waits for the sweep", async () => {
        const taskId = await newTask({ timezoneMode: "follow" });

        vi.setSystemTime(Date.parse("2026-12-25T08:00:20Z"));
        await call(updateUserSettings, { timezone: NEW_YORK });
        await call(updateTask, { cronExpression: "0 10 * * *", dependsOn: [], instructions: "Read the news", taskId, title: "News" });

        expect(await nextRun("tasks", taskId)).toBe("2026-12-25T15:00:00.000Z");
        expect(await row("tasks", taskId)).toMatchObject({ timezone: NEW_YORK, timezoneMode: "follow" });
    });

    it("leaves a task whose schedule was stopped without a next run", async () => {
        const taskId = await newTask({ timezoneMode: "follow" });

        await harness.run(async (ctx: any) => await patchById(ctx.db, "tasks", taskId as never, { nextRunAt: undefined }));
        await call(updateUserSettings, { timezone: NEW_YORK });

        const stopped = await row("tasks", taskId);

        expect(stopped.nextRunAt).toBeUndefined();
        expect(stopped.timezone).toBe(NEW_YORK);
    });

    it("keeps the last zone when the setting is cleared, and takes up the one that is set next", async () => {
        const taskId = await newTask({ timezoneMode: "follow" });

        await call(updateUserSettings, { timezone: "" });
        expect(await zoneOf("tasks", taskId)).toBe(BERLIN);

        await call(initializeUserSettings, { timezone: NEW_YORK });
        expect(await zoneOf("tasks", taskId)).toBe(NEW_YORK);
        await expect(call(updateUserSettings, { timezone: "Mars/Base" })).rejects.toThrow("Unknown time zone");
    });

    it("says in the data export that a trigger follows its owner's zone", async () => {
        await newTrigger({ timezoneMode: "follow" });

        const { triggers } = await harness.run(async (ctx: any) => await ctx.runQuery(collectTriggersForExport, { userId: USER }));

        expect(triggers).toMatchObject([{ timezone: BERLIN, timezoneMode: "follow" }]);
    });

    it("fixes a trigger that followed when an edit names a zone, or keeps the zone in force", async () => {
        const triggerId = await newTrigger({ timezoneMode: "follow" });

        await call(updateTrigger, { timezoneMode: "fixed", triggerId });
        await call(updateUserSettings, { timezone: NEW_YORK });

        const fixed = await row("triggers", triggerId);

        expect(fixed.timezone).toBe(BERLIN);
        expect(fixed.timezoneMode).toBeUndefined();

        await call(updateTrigger, { timezoneMode: "follow", triggerId });
        expect(await row("triggers", triggerId)).toMatchObject({ timezone: NEW_YORK, timezoneMode: "follow" });

        await call(updateTrigger, { timezone: BERLIN, triggerId });

        const named = await row("triggers", triggerId);

        expect(named.timezoneMode).toBeUndefined();
    });
});
