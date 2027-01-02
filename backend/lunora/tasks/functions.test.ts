/**
 * The cost gates on the public task procedures: an anonymous account can
 * neither create nor start a task, a task can only name a model the picker
 * offers (or the user's own endpoint), and recurring tasks are capped per user.
 */
import { lunoraTest } from "@lunora/testing";
import { MODEL_REGISTRY } from "@neore/ai/models";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { selectableTextModels } from "../skills/builder-logic";
import { ANONYMOUS_TASKS_MESSAGE } from "./account";
import {
    cancelTask,
    createGoal,
    createTask,
    getTaskBoard,
    getThreadTasks,
    pauseTaskSchedule,
    resumeTaskSchedule,
    reviewTask,
    runTask,
    TASK_SPACE_UNKNOWN_MESSAGE,
    updateGoal,
    updateTask,
} from "./functions";
import { checkDueTasks } from "./internal";
import { MAX_RECURRING_TASKS_PER_USER } from "./logic";

// `user` is a `.global()` (D1) table the in-memory harness cannot write: the
// session comes off the harness identity and the account off this map.
const { sessionFrom, users } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
        users: new Map<string, { isAnonymous?: boolean }>(),
    };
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

// `projects` is a `.global()` table the harness cannot write: what the caller may read and file into is set here.
const { projectAccess } = vi.hoisted(() => {
    return { projectAccess: new Map<string, "read" | "write">() };
});

vi.mock("../projects/functions", () => {
    return {
        readableProject: async (_ctx: unknown, projectId: string) => (projectAccess.has(projectId) ? { _id: projectId } : null),
        writableProject: async (_ctx: unknown, projectId: string) => (projectAccess.get(projectId) === "write" ? { _id: projectId } : null),
    };
});

vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) => {
            const user = users.get(userId);

            return user ? { _id: userId, ...user } : null;
        },
    };
});

const USER = "user-a";
const GUEST = "user-guest";
const PICKABLE = selectableTextModels(MODEL_REGISTRY)[0]!.id;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

// A bare identity names no sign-in to place, which creating a task refuses: these callers are API keys, which are personal.
const as = (userId: string) => harness.withIdentity({ apiKeyId: "key-1", apiKeyScopes: {}, authMethod: "api_key", userId } as never);

const definition = (overrides: Record<string, unknown> = {}) => {
    return { dependsOn: [], instructions: "Summarise the news", title: "News", ...overrides };
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
    users.clear();
    users.set(USER, {});
    users.set(GUEST, { isAnonymous: true });
    projectAccess.clear();
});

afterEach(() => {
    harness.close();
});

describe("the space a task is created in", () => {
    const SESSION_ORG = "org-session";
    const HOUR_MS = 60 * 60 * 1000;

    /** A session of USER, active in `organizationId` (a member of it), and the id it was stored under. */
    const signIn = async (organizationId?: string): Promise<string> =>
        await harness.run(async (ctx: any) => {
            if (organizationId) {
                await ctx.db.insert("member", { createdAt: 0, organizationId, role: "member", userId: USER });
            }

            return await ctx.db.insert("session", {
                createdAt: 0,
                expiresAt: Date.now() + HOUR_MS,
                token: "token-1",
                updatedAt: 0,
                userId: USER,
                ...(organizationId && { activeOrganizationId: organizationId }),
            });
        });

    const taskRow = async () => await harness.run(async (ctx: any) => await ctx.db.tasks.findFirst({ where: { userId: USER } }));

    it("is the organization of an app's grant sign-in, which has no `activeOrganization` of its own", async () => {
        const grantSessionId = await signIn(SESSION_ORG);

        await harness.withIdentity({ grantSessionId, userId: USER } as never).mutation(createTask as never, definition() as never);

        expect(await taskRow()).toMatchObject({ organizationId: SESSION_ORG });
    });

    it("is personal for a verified session with no organization", async () => {
        const sessionId = await signIn();

        await harness.withIdentity({ sessionId, userId: USER } as never).mutation(createTask as never, definition() as never);

        const row = await taskRow();

        expect(row.organizationId).toBeUndefined();
    });

    it("is refused, never stored as personal, when the sign-in names no session the server can confirm", async () => {
        await expect(harness.withIdentity({ userId: USER } as never).mutation(createTask as never, definition() as never)).rejects.toThrow(
            TASK_SPACE_UNKNOWN_MESSAGE,
        );

        expect(await taskRow()).toBeNull();
    });

    it("is personal for an API key, which has no active organization, as the chats it starts are", async () => {
        await as(USER).mutation(createTask as never, definition() as never);

        const row = await taskRow();

        expect(row.organizationId).toBeUndefined();
    });
});

describe("who a task's words are", () => {
    const signIn = async (): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("session", { createdAt: 0, expiresAt: Date.now() + 60 * 60 * 1000, token: "token-1", updatedAt: 0, userId: USER }),
        );
    const row = async () => await harness.run(async (ctx: any) => await ctx.db.tasks.findFirst({ where: { userId: USER } }));
    const createAs = async (identity: Record<string, unknown>) =>
        (await harness.withIdentity({ userId: USER, ...identity } as never).mutation(createTask as never, definition() as never)) as { taskId: string };

    it("are a key's where a key made it", async () => {
        await as(USER).mutation(createTask as never, definition() as never);

        await expect(row()).resolves.toMatchObject({ byKey: true });
    });

    it("are the person's where they made it in the app", async () => {
        await createAs({ sessionId: await signIn() });

        await expect(row()).resolves.toMatchObject({ byKey: false });
    });

    it("are a key's once a key edited the task", async () => {
        const { taskId } = await createAs({ sessionId: await signIn() });

        await as(USER).mutation(updateTask as never, { ...definition(), taskId } as never);

        await expect(row()).resolves.toMatchObject({ byKey: true });
    });

    it("are nobody's to say where the sign-in is not the person's own, at the start or later", async () => {
        const grantSessionId = await signIn();

        await createAs({ grantSessionId });

        await expect(row()).resolves.not.toHaveProperty("byKey");

        const first = await row();

        await harness.run(async (ctx: any) => await ctx.db.delete("tasks", first._id));

        const { taskId } = await createAs({ sessionId: await signIn() });

        await harness.withIdentity({ grantSessionId, userId: USER } as never).mutation(updateTask as never, { ...definition(), taskId } as never);

        await expect(row()).resolves.not.toHaveProperty("byKey");
    });
});

describe("anonymous accounts", () => {
    it("cannot create a task", async () => {
        await expect(as(GUEST).mutation(createTask as never, definition() as never)).rejects.toThrow(ANONYMOUS_TASKS_MESSAGE);
    });

    it("cannot start one they somehow already own", async () => {
        const taskId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    dependsOn: [],
                    instructions: "x",
                    maxRepairRounds: 2,
                    recurring: false,
                    status: "todo",
                    title: "x",
                    updatedAt: 1,
                    userId: GUEST,
                }),
        );

        await expect(as(GUEST).mutation(runTask as never, { taskId } as never)).rejects.toThrow(ANONYMOUS_TASKS_MESSAGE);
    });
});

describe("task model", () => {
    it("accepts a model the picker offers and the user's own endpoint", async () => {
        await expect(as(USER).mutation(createTask as never, definition({ model: PICKABLE }) as never)).resolves.toMatchObject({ taskId: expect.any(String) });
        await expect(as(USER).mutation(createTask as never, definition({ model: "custom:provider-1:llama" }) as never)).resolves.toMatchObject({
            taskId: expect.any(String),
        });
    });

    it("refuses any other model string", async () => {
        const listedOnly = MODEL_REGISTRY.find((model) => model.provider === "external");

        for (const model of ["not-a-model", ...(listedOnly ? [listedOnly.id] : [])]) {
            await expect(as(USER).mutation(createTask as never, definition({ model }) as never), model).rejects.toThrow("not available for tasks");
        }
    });
});

describe("hidden characters in a task", () => {
    const stored = async (taskId: string) => await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

    it("stores the instructions, title and success criteria without them", async () => {
        const { taskId } = (await as(USER).mutation(
            createTask as never,
            definition({ instructions: "Summarise\u{E0069}\u{E0067} the news\u{202E}", successCriteria: "Short\u{E0041}", title: "News\u{E0042}" }) as never,
        )) as { taskId: string };

        expect(await stored(taskId)).toMatchObject({ instructions: "Summarise the news", successCriteria: "Short", title: "News" });
    });

    it("refuses instructions that were only hidden characters", async () => {
        await expect(as(USER).mutation(createTask as never, definition({ instructions: "\u{E0069}\u{E0067}" }) as never)).rejects.toThrow(
            "Instructions is required",
        );
    });
});

describe("task projects", () => {
    it("refuse a project the caller can read but not file into, such as a colleague's", async () => {
        projectAccess.set("project-colleague", "read");
        projectAccess.set("project-own", "write");

        await expect(as(USER).mutation(createTask as never, definition({ projectId: "project-colleague" }) as never)).rejects.toThrow(
            "only be filed in your own projects",
        );
        await expect(as(USER).mutation(createTask as never, definition({ projectId: "project-unknown" }) as never)).rejects.toThrow("Project not found");
        await expect(as(USER).mutation(createTask as never, definition({ projectId: "project-own" }) as never)).resolves.toMatchObject({});
    });

    it("drop a project the owner can no longer read when the task is edited, but refuse choosing one", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };

        // A project that was set while readable and is gone now (deleted, or the owner left its organization).
        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { projectId: "project-gone" }));

        await expect(as(USER).mutation(updateTask as never, definition({ projectId: "project-gone", taskId, title: "Renamed" }) as never)).resolves.toBeNull();

        const row: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

        expect(row).toMatchObject({ title: "Renamed" });
        expect(row.projectId).toBeUndefined();

        await expect(as(USER).mutation(updateTask as never, definition({ projectId: "project-other", taskId }) as never)).rejects.toThrow("Project not found");
    });
});

describe("a task the assistant made, given its schedule again", () => {
    const AGENT_LIMIT = 10;

    const agentTask = async (fields: Record<string, unknown>): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    createdBy: "agent",
                    dependsOn: [],
                    instructions: "x",
                    maxRepairRounds: 1,
                    status: "todo",
                    title: "Assistant task",
                    updatedAt: 1,
                    userId: USER,
                    ...fields,
                }),
        );
    const recurringAgentTasks = async (count: number): Promise<void> => {
        for (let index = 0; index < count; index += 1) {
            await agentTask({ cronExpression: "0 9 * * 1", nextRunAt: Date.now() + 86_400_000, recurring: true });
        }
    };
    const restoreSchedule = async (taskId: string) =>
        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * 1", instructions: "x", taskId, title: "Assistant task" }) as never);

    it("is refused at the cap of the assistant's follow-ups, in words for the person", async () => {
        await recurringAgentTasks(AGENT_LIMIT);

        const paused = await agentTask({ recurring: false });

        await expect(restoreSchedule(paused)).rejects.toThrow("You already have 10 follow-ups the assistant set up that are on or repeating");
    });

    it("is allowed while a place is left, and a task the person made is never counted against it", async () => {
        await recurringAgentTasks(AGENT_LIMIT - 1);

        const paused = await agentTask({ recurring: false });

        await expect(restoreSchedule(paused)).resolves.toBeNull();

        const own = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };

        await expect(as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * 1", taskId: own.taskId }) as never)).resolves.toBeNull();
    });

    it("can still be edited without a change of schedule while the person holds the cap", async () => {
        await recurringAgentTasks(AGENT_LIMIT);

        const running = await agentTask({ cronExpression: "0 9 * * 1", nextRunAt: Date.now() + 86_400_000, recurring: true });

        await expect(restoreSchedule(running)).resolves.toBeNull();
    });
});

describe("locked chats", () => {
    it("refuse choosing to keep a thread whose chat is locked", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *" }) as never)) as { taskId: string };
        const thread = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { lockedAt: 1, status: "active", title: "Task: News", userId: USER }),
        );

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { lastRunThreadId: thread }));

        await expect(
            as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", runDestination: "continue_thread", taskId }) as never),
        ).rejects.toThrow("is locked");
        await expect(
            as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", taskId, title: "Renamed" }) as never),
        ).resolves.toBeNull();
    });
});

describe("coding-agent tasks", () => {
    it("refuse a project or a run destination, which a coding agent cannot use", async () => {
        const codingAgent = { agent: "codex", repoUrl: "anolilab/neore" };

        await expect(as(USER).mutation(createTask as never, definition({ codingAgent, projectId: "project-a" }) as never)).rejects.toThrow(
            "cannot have a project or a run destination",
        );
        await expect(
            as(USER).mutation(createTask as never, definition({ codingAgent, cronExpression: "0 9 * * *", runDestination: "continue_thread" }) as never),
        ).rejects.toThrow("cannot have a project or a run destination");
    });
});

describe("recurring tasks", () => {
    it(`are capped at ${String(MAX_RECURRING_TASKS_PER_USER)} per user, on create and on edit`, async () => {
        for (let index = 0; index < MAX_RECURRING_TASKS_PER_USER; index += 1) {
            await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *", title: `R${String(index)}` }) as never);
        }

        await expect(as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *" }) as never)).rejects.toThrow("recurring tasks");

        // A one-off still goes through, and cannot be turned into a recurring one.
        const { taskId } = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };

        await expect(as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", taskId }) as never)).rejects.toThrow("recurring tasks");

        // Editing one of the recurring ones does not count it against itself.
        const rows: any[] = await harness.run(async (ctx: any) => await ctx.db.query("tasks").collect());
        const recurring = rows.find((task) => task.recurring);

        await expect(as(USER).mutation(updateTask as never, definition({ cronExpression: "0 10 * * *", taskId: recurring._id }) as never)).resolves.toBeNull();
    });

    it("drop a recorded skip once the schedule changes or is removed, and keep it otherwise", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *" }) as never)) as { taskId: string };
        const markSkipped = async () =>
            await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { lastSkippedAt: 1000, lastSkipReason: "still_running" }));
        const skipOf = async () => {
            const row: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

            return [row.lastSkippedAt, row.lastSkipReason];
        };

        await markSkipped();
        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", taskId, title: "Renamed" }) as never);
        expect(await skipOf()).toStrictEqual([1000, "still_running"]);

        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 10 * * *", taskId }) as never);
        expect(await skipOf()).toStrictEqual([undefined, undefined]);

        await markSkipped();
        await as(USER).mutation(updateTask as never, definition({ taskId }) as never);
        expect(await skipOf()).toStrictEqual([undefined, undefined]);
    });
});

describe("a task that waits after each run", () => {
    const HOUR = 60 * 60_000;
    const row = async (taskId: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));
    const create = async (overrides: Record<string, unknown> = {}): Promise<string> => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ waitAfterRunMinutes: 60, ...overrides }) as never)) as { taskId: string };

        return taskId;
    };

    it("first starts after one wait, repeats, and takes no clock schedule, zone or wait out of range", async () => {
        const before = Date.now();
        const task = await row(await create());

        expect(task).toMatchObject({ recurring: true, waitAfterRunMinutes: 60 });
        expect(task.nextRunAt).toBeGreaterThanOrEqual(before + HOUR);
        expect(task.nextRunAt).toBeLessThanOrEqual(Date.now() + HOUR);

        await expect(create({ cronExpression: "0 9 * * *" })).rejects.toThrow("not both");
        await expect(create({ timezone: "Europe/Berlin" })).rejects.toThrow("on a schedule has a time zone");
        await expect(create({ waitAfterRunMinutes: 14 })).rejects.toThrow("whole number of minutes");
        await expect(create({ waitAfterRunMinutes: 60.5 })).rejects.toThrow("whole number of minutes");
        await expect(create({ waitAfterRunMinutes: 365 * 24 * 60 + 1 })).rejects.toThrow("whole number of minutes");
    });

    it("keeps its schedule when a client that does not know the wait saves it, and drops it only when asked", async () => {
        const taskId = await create();
        const { nextRunAt } = await row(taskId);

        await as(USER).mutation(updateTask as never, definition({ taskId, title: "Renamed" }) as never);
        expect(await row(taskId)).toMatchObject({ nextRunAt, recurring: true, title: "Renamed", waitAfterRunMinutes: 60 });

        await as(USER).mutation(updateTask as never, definition({ taskId, waitAfterRunMinutes: 120 }) as never);
        expect(await row(taskId)).toMatchObject({ nextRunAt: expect.toSatisfy((at: number) => at > nextRunAt) });

        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", taskId }) as never);
        expect(await row(taskId)).toMatchObject({ cronExpression: "0 9 * * *", recurring: true });
        expect(await row(taskId)).not.toHaveProperty("waitAfterRunMinutes");

        await as(USER).mutation(updateTask as never, definition({ taskId, waitAfterRunMinutes: 60 }) as never);
        expect(await row(taskId)).not.toHaveProperty("cronExpression");

        await as(USER).mutation(updateTask as never, definition({ taskId, waitAfterRunMinutes: null }) as never);
        expect(await row(taskId)).toMatchObject({ recurring: false });
        expect(await row(taskId)).not.toHaveProperty("nextRunAt");
    });

    it.each([
        ["an approval", "needs_review", reviewTask, { decision: "approve" }],
        ["a rejection", "needs_review", reviewTask, { decision: "reject" }],
        ["a cancel", "running", cancelTask, {}],
    ])("counts the wait again from %s, and shows no next run until then", async (_name, status, procedure, args) => {
        const taskId = await create();

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { nextRunAt: 1000, status }));

        const shown = async () => ((await as(USER).query(getTaskBoard as never, {} as never)) as { tasks: { nextRunAt: number | null }[] }).tasks[0]?.nextRunAt;

        expect(await shown()).toBeNull();

        const before = Date.now();

        await as(USER).mutation(procedure as never, { ...args, taskId } as never);
        expect(await shown()).toBeGreaterThanOrEqual(before + HOUR);
    });
});

describe("a task's messenger announcement", () => {
    const deliverToOf = async (taskId: string) => {
        const row: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

        return row.deliverTo;
    };

    const announcing = async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *" }) as never)) as { taskId: string };

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId, { deliverTo: "conn-1" }));

        return taskId;
    };

    it("is kept while the task stays recurring and is dropped when it stops being, or a coding agent takes it", async () => {
        const taskId = await announcing();

        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 10 * * *", taskId, title: "Renamed" }) as never);
        expect(await deliverToOf(taskId)).toBe("conn-1");

        await as(USER).mutation(updateTask as never, definition({ taskId }) as never);
        expect(await deliverToOf(taskId)).toBeUndefined();

        const again = await announcing();
        const codingAgent = { agent: "codex", repoUrl: "anolilab/neore" };

        await as(USER).mutation(updateTask as never, definition({ codingAgent, cronExpression: "0 9 * * *", taskId: again }) as never);
        expect(await deliverToOf(again)).toBeUndefined();
    });
});

describe("review decisions and waiting dependents", () => {
    const DAY = 24 * 60 * 60_000;
    const T0 = Date.UTC(2026, 10, 1, 9);

    afterEach(() => {
        vi.useRealTimers();
    });

    it("restarts a dependent's stuck clock when its review dependency is rejected", async () => {
        const row = (overrides: Record<string, unknown>) => {
            return {
                attemptCount: 0,
                createdAt: 1,
                dependsOn: [],
                instructions: "x",
                maxRepairRounds: 2,
                recurring: false,
                status: "todo",
                title: "t",
                updatedAt: T0,
                userId: USER,
                ...overrides,
            };
        };
        const review = await harness.run(async (ctx: any) => await ctx.db.insert("tasks", row({ status: "needs_review", title: "Review" })));
        const waiting = await harness.run(
            async (ctx: any) => await ctx.db.insert("tasks", row({ dependsOn: [review], status: "blocked", stuckCheckAt: T0 + 2 * DAY, title: "Waiting" })),
        );

        // Five idle days later the owner rejects the review: the wait was theirs, not idle time for the dependent.
        const rejectedAt = T0 + 5 * DAY;

        vi.useFakeTimers({ now: rejectedAt, toFake: ["Date"] });
        await as(USER).mutation(reviewTask as never, { decision: "reject", taskId: review } as never);

        const dependent: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", waiting));

        expect(dependent.updatedAt).toBe(rejectedAt);
        expect(dependent.stuckCheckAt).toBe(rejectedAt + 2 * DAY);
    });

    it("restarts a dependent's stuck clock when its review dependency is retried", async () => {
        const review = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    dependsOn: [],
                    instructions: "x",
                    maxRepairRounds: 2,
                    recurring: false,
                    status: "needs_review",
                    title: "Review",
                    updatedAt: T0,
                    userId: USER,
                }),
        );
        const waiting = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    dependsOn: [review],
                    instructions: "x",
                    maxRepairRounds: 2,
                    recurring: false,
                    status: "blocked",
                    stuckCheckAt: T0 + 2 * DAY,
                    title: "Waiting",
                    updatedAt: T0,
                    userId: USER,
                }),
        );

        // Five idle days later the owner retries the review: the dependent waited for that decision, not for its own idleness.
        const retriedAt = T0 + 5 * DAY;

        vi.useFakeTimers({ now: retriedAt, toFake: ["Date"] });
        await as(USER).mutation(reviewTask as never, { decision: "retry", taskId: review } as never);

        const dependent: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", waiting));

        expect(dependent.updatedAt).toBe(retriedAt);
        expect(dependent.stuckCheckAt).toBe(retriedAt + 2 * DAY);
    });
});

describe("cancelling a failed task", () => {
    it("moves a failed task to todo, a status the stuck ladder never reads, so cancelling sends no push", async () => {
        const taskId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    dependsOn: [],
                    instructions: "x",
                    lastError: "boom",
                    maxRepairRounds: 2,
                    recurring: false,
                    status: "failed",
                    stuckCheckAt: 1,
                    title: "Broke",
                    updatedAt: 1,
                    userId: USER,
                }),
        );

        await as(USER).mutation(cancelTask as never, { taskId } as never);

        const row: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId));

        expect(row.status).toBe("todo");
        expect(row.updatedAt).not.toBe(1);

        // The stuck sweep runs with the check that was due: a task that is no longer failed or blocked must not be notified.
        await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTasks, {}));

        const notices: any[] = await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("notifications").collect();

            return rows.filter((notice: any) => notice.type === "task_stuck" && notice.userId === USER);
        });

        expect(notices).toStrictEqual([]);
    });
});

/** The version of the only task, as its form reads it. */
const revisionNow = async (): Promise<string> => {
    const board: any = await as(USER).query(getTaskBoard as never, {} as never);

    return board.tasks[0].revision;
};

describe("a schedule that was paused because its runs could not start", () => {
    const pausedTask = async (): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("tasks", {
                    ...definition(),
                    attemptCount: 0,
                    createdAt: 1,
                    cronExpression: "0 9 * * *",
                    maxRepairRounds: 2,
                    recurring: true,
                    runStreak: { count: 3, told: "model" },
                    schedulePaused: { at: 1, reason: "The model is gone." },
                    status: "failed",
                    updatedAt: 1,
                    userId: USER,
                }),
        );
    const read = async (taskId: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId as never));

    it("is shown with its reason and starts again when its owner turns it back on, not anyone else", async () => {
        const taskId = await pausedTask();
        const board: any = await as(USER).query(getTaskBoard as never, {} as never);

        expect(board.tasks[0]).toMatchObject({ nextRunAt: null, schedulePausedReason: "The model is gone." });
        await expect(as("user-b").mutation(resumeTaskSchedule as never, { taskId } as never)).rejects.toThrow("Task not found");

        await as(USER).mutation(resumeTaskSchedule as never, { taskId } as never);

        const task = await read(taskId);

        expect(task.nextRunAt).toBeGreaterThan(Date.now());
        expect(task).not.toHaveProperty("schedulePaused");
        expect(task).not.toHaveProperty("runStreak");
        expect(task.stuckCheckAt).toBeGreaterThan(Date.now());
    });

    it("starts again with an edit", async () => {
        const taskId = await pausedTask();

        await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", taskId, title: "Fixed" }) as never);

        const task = await read(taskId);

        expect(task.nextRunAt).toBeGreaterThan(Date.now());
        expect(task).not.toHaveProperty("schedulePaused");
    });

    it("stays paused when it was paused after the form was opened, and starts again with an edit made on the paused task", async () => {
        const taskId = await pausedTask();
        const { schedulePaused: paused } = await read(taskId);
        const pause = async (schedulePaused: unknown) =>
            await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId as never, { schedulePaused }));
        const save = async (revision: string) =>
            await as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", revision, taskId, title: "Mine" }) as never);

        await pause(null);

        const opened = await revisionNow();

        await pause(paused);

        await expect(save(opened)).rejects.toMatchObject({ data: { code: "TASK_CHANGED" } });
        expect(await read(taskId)).toMatchObject({ schedulePaused: paused, title: definition().title });

        await save(await revisionNow());

        expect(await read(taskId)).not.toHaveProperty("schedulePaused");
    });
});

describe("a schedule its owner pauses", () => {
    const read = async (taskId: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId as never));
    const patch = async (taskId: string, values: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId as never, values));
    const daily = async (overrides: Record<string, unknown> = {}): Promise<string> => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *", ...overrides }) as never)) as {
            taskId: string;
        };

        return taskId;
    };
    const pause = async (taskId: string, userId = USER) => await as(userId).mutation(pauseTaskSchedule as never, { taskId } as never);

    it("starts no slot until they turn it back on, and drops a look under way", async () => {
        const taskId = await daily();

        // A slot that is due: the sweep would start it.
        await patch(taskId, { nextRunAt: 1, precheckLook: { slotAt: 1, startedAt: 1, token: "look-1" } });
        await expect(pause(taskId, "user-b")).rejects.toThrow("Task not found");
        await pause(taskId);

        const task = await read(taskId);

        expect(task.schedulePaused).toMatchObject({ reason: "You paused this schedule." });
        expect(task).not.toHaveProperty("nextRunAt");
        expect(task).not.toHaveProperty("precheckLook");

        await harness.run(async (ctx: any) => await ctx.runMutation(checkDueTasks, {}));

        expect(await read(taskId)).toMatchObject({ status: "todo" });

        await as(USER).mutation(resumeTaskSchedule as never, { taskId } as never);

        const resumed = await read(taskId);

        expect(resumed.nextRunAt).toBeGreaterThan(Date.now());
        expect(resumed).not.toHaveProperty("schedulePaused");
    });

    it("does not run a task that waited for another once that one is approved", async () => {
        const { taskId: other } = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };
        const taskId = await daily({ dependsOn: [other] });

        await patch(other, { status: "needs_review" });
        await patch(taskId, { status: "blocked", stuckCheckAt: 1 });
        await pause(taskId);
        await as(USER).mutation(reviewTask as never, { decision: "approve", taskId: other } as never);

        const task = await read(taskId);

        expect(task).toMatchObject({ status: "todo" });
        expect(task).not.toHaveProperty("stuckCheckAt");
    });

    it("keeps the reason a schedule already stopped for", async () => {
        const taskId = await daily();
        const schedulePaused = { at: 1, reason: "The model is gone." };

        await patch(taskId, { nextRunAt: null, schedulePaused });
        await pause(taskId);

        expect(await read(taskId)).toMatchObject({ schedulePaused });
    });

    it("is refused for a task that does not repeat", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };

        await expect(pause(taskId)).rejects.toThrow("does not repeat");
    });

    it("makes an edit from before the pause an older version", async () => {
        const taskId = await daily();
        const revision = await revisionNow();

        await pause(taskId);

        await expect(
            as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", revision, taskId, title: "Mine" }) as never),
        ).rejects.toMatchObject({ data: { code: "TASK_CHANGED" } });
    });

    it("stays off when a run ends that waits after each run", async () => {
        const taskId = await daily({ cronExpression: undefined, waitAfterRunMinutes: 60 });

        await patch(taskId, { status: "running" });
        await pause(taskId);
        await as(USER).mutation(cancelTask as never, { taskId } as never);

        expect(await read(taskId)).not.toHaveProperty("nextRunAt");
    });
});

describe("the tasks a chat belongs to", () => {
    const addRun = async (taskId: string, threadId: string) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("taskRuns", { cycle: "c1", origin: "schedule", round: 0, startedAt: 1, status: "passed", taskId, threadId, userId: USER }),
        );
    const create = async (overrides: Record<string, unknown> = {}): Promise<string> => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition(overrides) as never)) as { taskId: string };

        return taskId;
    };
    const ofThread = async (threadId: string, userId = USER): Promise<any[]> =>
        (await as(userId).query(getThreadTasks as never, { threadId } as never)) as any[];

    it("are those that ran in it or were proposed in it, each once, and only its owner's", async () => {
        const ran = await create({ cronExpression: "0 9 * * *", title: "Ran here" });
        const proposed = await create({ title: "Proposed here" });

        await create({ title: "Elsewhere" });
        await addRun(ran, "thread-1");
        await addRun(ran, "thread-1");
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("tasks", ran as never, { sourceThreadId: "thread-1" });
            await ctx.db.patch("tasks", proposed as never, { createdBy: "agent", sourceThreadId: "thread-1" });
        });

        expect(await ofThread("thread-1")).toMatchObject([
            { _id: ran, canPause: true, paused: null, repeats: true, title: "Ran here" },
            { _id: proposed, canPause: false, nextRunAt: null, repeats: false, title: "Proposed here" },
        ]);
        expect(await ofThread("thread-2")).toStrictEqual([]);
        // Someone else who can open the chat is told nothing.
        expect(await ofThread("thread-1", "user-b")).toStrictEqual([]);
    });

    it("says a schedule is paused, and who paused it", async () => {
        const taskId = await create({ cronExpression: "0 9 * * *" });

        await addRun(taskId, "thread-1");
        await as(USER).mutation(pauseTaskSchedule as never, { taskId } as never);

        expect(await ofThread("thread-1")).toMatchObject([{ canPause: false, nextRunAt: null, paused: { byPerson: true } }]);
    });
});

describe("an edit made on an older version of a task", () => {
    it("is refused once the task was changed elsewhere, and leaves that change", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition() as never)) as { taskId: string };
        const revision = await revisionNow();

        // Without a version, as a client from before it sends it.
        await as(USER).mutation(updateTask as never, definition({ instructions: "Newer words", taskId }) as never);

        await expect(as(USER).mutation(updateTask as never, definition({ revision, taskId, title: "Mine" }) as never)).rejects.toMatchObject({
            data: { code: "TASK_CHANGED" },
        });

        const row: any = await harness.run(async (ctx: any) => await ctx.db.get("tasks", taskId as never));

        expect(row).toMatchObject({ instructions: "Newer words", title: definition().title });
    });

    it("is saved when only runs, the delivery or a followed zone moved on", async () => {
        const { taskId } = (await as(USER).mutation(createTask as never, definition({ cronExpression: "0 9 * * *" }) as never)) as { taskId: string };

        await harness.run(async (ctx: any) => await ctx.db.patch("tasks", taskId as never, { timezone: "Europe/Berlin", timezoneMode: "follow" }));

        const revision = await revisionNow();

        await harness.run(
            async (ctx: any) =>
                await ctx.db.patch("tasks", taskId as never, {
                    attemptCount: 3,
                    lastError: "No.",
                    status: "failed",
                    timezone: "Asia/Tokyo",
                    updatedAt: Date.now(),
                }),
        );

        await expect(
            as(USER).mutation(updateTask as never, definition({ cronExpression: "0 9 * * *", revision, taskId, title: "Mine" }) as never),
        ).resolves.toBeNull();
    });
});

describe("an edit made on an older version of a goal", () => {
    const words = { description: "Before June", successCriteria: "It is live", title: "Launch" };
    const createOne = async (): Promise<string> => {
        const { goalId } = (await as(USER).mutation(createGoal as never, words as never)) as { goalId: string };

        return goalId;
    };
    const boardGoal = async (): Promise<{ revision: string }> => {
        const board: any = await as(USER).query(getTaskBoard as never, {} as never);

        return board.goals[0];
    };
    const save = async (goalId: string, overrides: Record<string, unknown>) =>
        await as(USER).mutation(updateGoal as never, { ...words, goalId, status: "active", ...overrides } as never);
    const read = async (goalId: string) => await harness.run(async (ctx: any) => await ctx.db.get("goals", goalId as never));

    it.each([{ description: "Before July" }, { status: "completed" }, { successCriteria: "It is sold" }, { title: "Relaunch" }])(
        "is refused once %o was saved elsewhere, and leaves that change",
        async (change) => {
            const goalId = await createOne();
            const { revision } = await boardGoal();

            // Without a version, as a client from before it sends it.
            await save(goalId, change);

            await expect(save(goalId, { revision, title: "Mine" })).rejects.toMatchObject({ data: { code: "GOAL_CHANGED" } });
            expect(await read(goalId)).toMatchObject({ ...words, status: "active", ...change });

            const latest = await boardGoal();

            await save(goalId, { revision: latest.revision, title: "Mine" });

            expect(await read(goalId)).toMatchObject({ title: "Mine" });
        },
    );

    it("is saved when only its tasks moved on", async () => {
        const goalId = await createOne();
        const { revision } = await boardGoal();

        await as(USER).mutation(createTask as never, definition({ goalId }) as never);
        await harness.run(async (ctx: any) => await ctx.db.patch("goals", goalId as never, { updatedAt: Date.now() + 1 }));

        await expect(boardGoal()).resolves.toMatchObject({ progress: { total: 1 } });
        await expect(save(goalId, { revision, title: "Mine" })).resolves.toBeNull();
    });
});
