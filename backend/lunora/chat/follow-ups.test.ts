/**
 * Follow-ups the agent proposes: off by default, created only through the one write that checks the setting, the chat, the text and the
 * cap, with the stored prompt equal to the one on the card, and created once however often an approval is redelivered.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TAINT_VERSION } from "../devices/lib/taint-version";
import { containsSecret } from "../lib/secret-redaction";
import schema from "../schema";
import { createFollowUp, followUpOffered } from "./follow-ups";
import { MAX_AGENT_AUTOMATIONS } from "./lib/follow-up-input";

const { routeWrites, users } = vi.hoisted(() => {
    return { routeWrites: [] as string[], users: new Map<string, { isAnonymous?: boolean }>() };
});

// The route of a trigger is a write to the GLOBAL table, which no shard transaction can take back: what is written is recorded here.
vi.mock("../lib/shard-routes", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/shard-routes")>();

    return {
        ...actual,
        setShardRoute: async (...args: Parameters<typeof actual.setShardRoute>) => {
            routeWrites.push(`${args[1]}:${args[2]}`);

            return await actual.setShardRoute(...args);
        },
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

const A = "user-a";
const B = "user-b";
const DAY_MS = 24 * 60 * 60 * 1000;
/** The clock every test runs on (`Date` is faked): the boundaries of a reminder's time are exact, never a race with a slow run. */
const NOW = Date.UTC(2026, 11, 2, 12, 0);
const MINUTE_MS = 60_000;
const FIVE_YEARS_MS = 5 * 365 * DAY_MS;

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;
let calls = 0;

const seedSettings = async (userId: string, followUpsEnabled: boolean | undefined): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { userId, ...(followUpsEnabled !== undefined && { followUpsEnabled }) });
    });
};

const seedThread = async (userId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => await ctx.db.insert("threads", { status: "active", userId, ...fields }));

const seedSummary = async (userId: string, threadId: string, taintedBy: string[]): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("threadContextSummaries", {
            coveredCount: 1,
            coveredUpToMessageId: "message-1",
            createdAt: 1,
            summary: "Earlier turns.",
            taintedBy,
            taintVersion: TAINT_VERSION,
            threadId,
            userId,
        });
    });
};

const at = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();

const reminderIn = (days: number): string => at(days * DAY_MS);

const proposal = (overrides: Record<string, unknown> = {}) => {
    calls += 1;

    return {
        instructions: "Chase the invoice with Acme",
        kind: "reminder",
        title: "Invoice",
        toolCallId: `call-${String(calls)}`,
        when: reminderIn(3),
        ...overrides,
    };
};

/** The proposals saved as rows, by chat and call, with the prompt each answers: the write judges the chat from the call's row and the run's prompt. */
const proposals = new Map<string, string>();

/** Saves the person's prompt and the assistant's call under it, once per chat and call; answers the prompt's id. */
const saveProposal = async (threadId: string, toolCallId: string): Promise<string> => {
    const known = proposals.get(`${threadId}:${toolCallId}`);

    if (known !== undefined) {
        return known;
    }

    const promptId: string = await harness.run(async (ctx: any) => {
        const rows: unknown[] = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
            .collect();
        const order = rows.length + 1;
        const id = await ctx.db.insert("messages", {
            message: { content: [{ text: "remind me", type: "text" }], role: "user" },
            order,
            status: "success",
            stepOrder: 0,
            threadId,
            tool: false,
        });

        await ctx.db.insert("messages", {
            message: { content: [{ input: {}, toolCallId, toolName: "scheduleFollowUp", type: "tool-call" }], role: "assistant" },
            order,
            status: "success",
            stepOrder: 1,
            threadId,
            tool: true,
        });

        return id;
    });

    proposals.set(`${threadId}:${toolCallId}`, promptId);

    return promptId;
};

const create = async (userId: string, threadId: string, fields: Record<string, unknown> = {}): Promise<any> => {
    const call = proposal(fields);
    const promptMessageId = await saveProposal(threadId, call.toolCallId);

    return await harness.run(async (ctx: any) => await ctx.runMutation(createFollowUp, { ...call, promptMessageId, threadId, userId }));
};

/** The status of one call's answer. */
const statusOf = async (userId: string, threadId: string, fields: Record<string, unknown> = {}): Promise<string> => {
    const result = await create(userId, threadId, fields);

    return result.status;
};

const rowsOf = async (table: string, userId: string): Promise<any[]> =>
    await harness.run(async (ctx: any) => {
        const rows: { userId: string }[] = await ctx.db.query(table).collect();

        return rows.filter((row) => row.userId === userId);
    });

const offered = async (userId: string, threadId: string): Promise<boolean> =>
    await harness.run(async (ctx: any) => await ctx.runQuery(followUpOffered, { threadId, userId }));

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    harness = lunoraTest(schema as never);
    users.clear();
    users.set(A, {});
    users.set(B, {});
    calls = 0;
    proposals.clear();
    routeWrites.length = 0;
});

afterEach(() => {
    vi.useRealTimers();
});

describe("createFollowUp", () => {
    it("creates nothing while the setting is off or absent", async () => {
        const threadId = await seedThread(A);

        expect(await create(A, threadId)).toMatchObject({ status: "refused" });

        await seedSettings(A, false);

        expect(await create(A, threadId)).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
        expect(await rowsOf("tasks", A)).toHaveLength(0);
    });

    it("an approved reminder creates one armed time trigger, marked as the agent's, holding exactly the shown prompt", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const when = reminderIn(3);
        const result = await create(A, threadId, { instructions: "Chase the invoice with Acme", title: "Invoice", when });

        expect(result).toMatchObject({ at: Date.parse(when), status: "created" });

        const [trigger] = await rowsOf("triggers", A);

        expect(await rowsOf("triggers", A)).toHaveLength(1);
        expect(trigger).toMatchObject({
            createdBy: "agent",
            enabled: true,
            eventSource: { at: Date.parse(when), kind: "time" },
            inputTemplate: "Chase the invoice with Acme",
            name: "Invoice",
            sourceThreadId: threadId,
            type: "event",
        });
        expect(trigger.nextTriggerAt).toBeTypeOf("number");
        expect(await rowsOf("tasks", A)).toHaveLength(0);
    });

    it("an approved recurring task creates one task, marked as the agent's, holding exactly the shown prompt", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const result = await create(A, threadId, {
            cron: "0 8 * * 1",
            instructions: "Summarise last week's notes",
            kind: "task",
            timezone: "Europe/Berlin",
            title: "Weekly notes",
            when: undefined,
        });

        expect(result).toMatchObject({ status: "created" });

        const [task] = await rowsOf("tasks", A);

        expect(await rowsOf("tasks", A)).toHaveLength(1);
        expect(task).toMatchObject({
            createdBy: "agent",
            cronExpression: "0 8 * * 1",
            instructions: "Summarise last week's notes",
            recurring: true,
            sourceThreadId: threadId,
            timezone: "Europe/Berlin",
            title: "Weekly notes",
        });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });

    it("runs a reminder on the chat's model, and after an agent switch on the model the switch made active", async () => {
        await seedSettings(A, true);

        const unswitched = await seedThread(A, { model: "custom:first" });
        // The switch leaves the creation model in `model` and caches the path's agent in `activeAgent`.
        const switched = await seedThread(A, { activeAgent: { kind: "model", model: "custom:second" }, model: "custom:first" });
        const refused = await seedThread(A, { activeAgent: { kind: "model", model: "not-a-model" }, model: "custom:first" });

        expect(await statusOf(A, unswitched, { toolCallId: "call-unswitched" })).toBe("created");
        expect(await statusOf(A, switched, { toolCallId: "call-switched" })).toBe("created");
        expect(await statusOf(A, refused, { toolCallId: "call-refused" })).toBe("created");

        const modelOf = async (threadId: string): Promise<string | undefined> => {
            const rows = await rowsOf("triggers", A);

            return rows.find((row) => row.sourceThreadId === threadId)?.model;
        };

        expect(await modelOf(unswitched)).toBe("custom:first");
        expect(await modelOf(switched)).toBe("custom:second");
        // The active agent decides, and a model that automations may not run falls back to the default, never to the creation model.
        expect(await modelOf(refused)).toBe(DEFAULT_CHAT_MODEL);
    });

    it("a redelivered approval creates once", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const first = await create(A, threadId, { toolCallId: "call-same" });
        const second = await create(A, threadId, { toolCallId: "call-same" });

        expect(first.status).toBe("created");
        expect(second.status).toBe("already_handled");
        expect(await rowsOf("triggers", A)).toHaveLength(1);
    });

    it("refuses a prompt that is only a secret, or holds one, and one with hidden characters (the card could not show it)", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const secret = `ghp_${"a1B2c3D4e5".repeat(4)}`;

        expect(containsSecret(secret)).toBe(true);
        expect(await create(A, threadId, { instructions: secret })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { instructions: `Call the API with ${secret} on Friday` })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { title: `Key ${secret}` })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { instructions: "Chase the​ invoice" })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { instructions: " ".repeat(3) })).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });

    it("refuses a reminder in the past or under a minute away, and accepts the exact minute", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        expect(await create(A, threadId, { when: at(-DAY_MS) })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { when: at(-1) })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { when: at(0) })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { when: at(10_000) })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { when: at(MINUTE_MS - 1) })).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);

        expect(await create(A, threadId, { when: at(MINUTE_MS) })).toMatchObject({ at: NOW + MINUTE_MS, status: "created" });
    });

    it("refuses a reminder past five years, and accepts the exact bound", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        expect(await create(A, threadId, { when: at(FIVE_YEARS_MS + 1) })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { when: at(6 * 365 * DAY_MS) })).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);

        expect(await create(A, threadId, { when: at(FIVE_YEARS_MS) })).toMatchObject({ at: NOW + FIVE_YEARS_MS, status: "created" });
    });

    it("refuses a time with no offset, and a task schedule that fires too often or on no day", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        expect(await create(A, threadId, { when: "2099-01-01T09:00:00" })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { cron: "* * * * *", kind: "task", timezone: "UTC", when: undefined })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { cron: "0 0 30 2 *", kind: "task", timezone: "UTC", when: undefined })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { cron: "0 8 * * 1" })).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
        expect(await rowsOf("tasks", A)).toHaveLength(0);
    });

    it("writes no route for a reminder the watcher capacity refuses: nothing fallible follows the global write", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        // Ten switched-on watchers is the most a person may have (`MAX_ACTIVE_EVENT_WATCHERS`).
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 10; index += 1) {
                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    enabled: true,
                    eventSource: { at: NOW + DAY_MS, kind: "time" },
                    model: "m",
                    name: `Watcher ${String(index)}`,
                    triggerCount: 0,
                    type: "event",
                    updatedAt: 1,
                    userId: A,
                });
            }
        });

        await expect(create(A, threadId)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "You can have 10 event triggers, routines and tasks that check first switched on at a time. Turn one off first.",
        });
        expect(routeWrites).toStrictEqual([]);
        expect(await rowsOf("triggers", A)).toHaveLength(10);
    });

    it("writes the route once, after the reminder is armed, for a reminder that is created", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const result = await create(A, threadId);

        expect(result.status).toBe("created");
        expect(routeWrites).toStrictEqual([`trigger:${result.triggerId as string}`]);
    });

    it("leaves no claim behind when the insert fails after it, so a redelivery creates (the claim and the insert share one shard transaction)", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        // A person's own recurring tasks at the cap make `insertTask` throw, after the claim was taken.
        const taskIds: string[] = await harness.run(async (ctx: any) => {
            const ids: string[] = [];

            for (let index = 0; index < 20; index += 1) {
                ids.push(
                    await ctx.db.insert("tasks", {
                        attemptCount: 0,
                        createdAt: 1,
                        cronExpression: "0 9 * * 1",
                        dependsOn: [],
                        instructions: "x",
                        maxRepairRounds: 1,
                        nextRunAt: NOW + DAY_MS,
                        recurring: true,
                        status: "todo",
                        title: `Task ${String(index)}`,
                        updatedAt: 1,
                        userId: A,
                    }),
                );
            }

            return ids;
        });
        const claims = async (): Promise<unknown[]> =>
            await harness.run(async (ctx: any) => {
                const rows: { scope: string }[] = await ctx.db.query("idempotencyClaims").collect();

                return rows.filter((row) => row.scope === "agent-follow-up");
            });
        const task = { cron: "0 8 * * 1", kind: "task", timezone: "UTC", toolCallId: "call-rollback", when: undefined };

        await expect(create(A, threadId, task)).rejects.toMatchObject({ code: "BAD_REQUEST", message: "You can have at most 20 recurring tasks" });
        expect(await claims()).toHaveLength(0);

        // The approval is redelivered once the person has room: it creates, and a third delivery finds the claim.
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("tasks", taskIds[0]);
        });

        expect(await statusOf(A, threadId, task)).toBe("created");
        expect(await statusOf(A, threadId, task)).toBe("already_handled");
        expect(await claims()).toHaveLength(1);
    });

    it("refuses the 11th active agent-created automation with the cap reason, and counts a fired reminder (switched off) as free", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        for (let index = 0; index < MAX_AGENT_AUTOMATIONS; index += 1) {
            const result =
                index % 2 === 0
                    ? await create(A, threadId, { when: reminderIn(index + 2) })
                    : await create(A, threadId, { cron: "0 8 * * 1", kind: "task", timezone: "UTC", title: `Task ${String(index)}`, when: undefined });

            expect(result.status).toBe("created");
        }

        const eleventh = await create(A, threadId, { when: reminderIn(20) });

        expect(eleventh.status).toBe("refused");
        expect(eleventh.reason).toContain(String(MAX_AGENT_AUTOMATIONS));
        expect(await rowsOf("triggers", A)).toHaveLength(5);
        expect(await rowsOf("tasks", A)).toHaveLength(5);

        // A reminder that fired switches itself off: it no longer counts.
        const [fired] = await rowsOf("triggers", A);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("triggers", fired._id, { enabled: false });
        });

        expect(await statusOf(A, threadId, { when: reminderIn(21) })).toBe("created");
    });

    it("does not count automations the person made themselves, or another person's", async () => {
        await seedSettings(A, true);
        await seedSettings(B, true);

        const threadId = await seedThread(A);
        const otherThread = await seedThread(B);

        for (let index = 0; index < MAX_AGENT_AUTOMATIONS; index += 1) {
            expect(await statusOf(B, otherThread, { when: reminderIn(index + 2) })).toBe("created");
        }

        expect(await statusOf(A, threadId)).toBe("created");
    });

    it("refuses in a chat that is not the owner's alone: another's, temporary, deleted", async () => {
        await seedSettings(A, true);

        const others = await seedThread(B);
        const temporary = await seedThread(A, { isTemporary: true });
        const deleted = await seedThread(A, { deleted: true });

        expect(await create(A, others)).toMatchObject({ status: "refused" });
        expect(await create(A, temporary)).toMatchObject({ status: "refused" });
        expect(await create(A, deleted)).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });

    it("refuses a chat switched to a computer's coding agent after the tool was offered", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        expect(await offered(A, threadId)).toBe(true);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", threadId, { runner: "host" });
        });

        expect(await create(A, threadId)).toMatchObject({ status: "refused" });
        expect(await offered(A, threadId)).toBe(false);
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });

    it("refuses an empty call id, and claims by chat and call so the same id in two chats creates in both", async () => {
        await seedSettings(A, true);

        const first = await seedThread(A);
        const second = await seedThread(A);

        await expect(create(A, first, { toolCallId: "" })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.toolCallId"),
        });
        expect(await rowsOf("triggers", A)).toHaveLength(0);

        expect(await statusOf(A, first, { toolCallId: "call-shared" })).toBe("created");
        expect(await statusOf(A, second, { toolCallId: "call-shared" })).toBe("created");
        expect(await statusOf(A, second, { toolCallId: "call-shared" })).toBe("already_handled");
        expect(await rowsOf("triggers", A)).toHaveLength(2);
    });

    it("refuses an anonymous (guest) account, and keeps no claim from the refused try", async () => {
        users.set(A, { isAnonymous: true });
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        expect(await create(A, threadId, { toolCallId: "call-guest" })).toMatchObject({ status: "refused" });
        expect(await create(A, threadId, { cron: "0 8 * * 1", kind: "task", timezone: "UTC", toolCallId: "call-guest-2", when: undefined })).toMatchObject({
            status: "refused",
        });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
        expect(await rowsOf("tasks", A)).toHaveLength(0);

        // The same call, once the account is real, still creates.
        users.set(A, {});
        expect(await statusOf(A, threadId, { toolCallId: "call-guest" })).toBe("created");
    });
});

describe("createFollowUp and what the chat's summaries folded away", () => {
    it("refuses when a summary folded attached text, a page or a tool result, which the tool no longer sees among the messages", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        await seedSummary(A, threadId, ["files"]);

        expect(await create(A, threadId)).toMatchObject({ status: "refused" });
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });

    it("refuses on a summary that folded only memory lookups too: the summary cannot show that", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        await seedSummary(A, threadId, ["knowledge"]);

        expect(await statusOf(A, threadId)).toBe("refused");
    });

    it("allows a chat whose summary folded only our own output", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        await seedSummary(A, threadId, []);

        expect(await statusOf(A, threadId)).toBe("created");
    });

    it("refuses an approval whose summary was written after the card was shown: the summary is read when the call is created", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        // The card was proposed on a clean chat (the proposal is saved first); a tainted summary landed while it waited.
        await saveProposal(threadId, "call-waiting");
        await seedSummary(A, threadId, ["web"]);

        expect(await statusOf(A, threadId, { toolCallId: "call-waiting" })).toBe("refused");
        expect(await rowsOf("triggers", A)).toHaveLength(0);
    });
});

describe("createFollowUp retried after its claim expired", () => {
    const CLAIM_LIFE_MS = 24 * 60 * 60 * 1000;

    it("does not create a second reminder or task: the created row names its call", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const reminder = { toolCallId: "call-reminder", when: reminderIn(5) };
        const task = { cron: "0 8 * * 1", kind: "task", timezone: "UTC", toolCallId: "call-task", when: undefined };

        expect(await statusOf(A, threadId, reminder)).toBe("created");
        expect(await statusOf(A, threadId, task)).toBe("created");

        // A day and a minute later the claims have lapsed (an approval whose result could not be saved is retried much later), yet the
        // rows made by those calls are still there.
        vi.setSystemTime(NOW + CLAIM_LIFE_MS + MINUTE_MS);

        expect(await statusOf(A, threadId, reminder)).toBe("already_handled");
        expect(await statusOf(A, threadId, task)).toBe("already_handled");
        expect(await rowsOf("triggers", A)).toHaveLength(1);
        expect(await rowsOf("tasks", A)).toHaveLength(1);
    });

    it("finds the row of this chat's call behind many rows of other chats that share the call id", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const other = await seedThread(A);

        // 25 automations of another chat made by calls that happened to use the same id, older than this chat's: a read of the call id
        // alone that stops at 20 rows never reaches the one that names this chat.
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < 25; index += 1) {
                const named = { createdBy: "agent", sourceThreadId: other, sourceToolCallId: "call-shared", userId: A };

                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    enabled: false,
                    eventSource: { at: NOW + DAY_MS, kind: "time" },
                    model: "m",
                    name: `Other ${String(index)}`,
                    triggerCount: 0,
                    type: "event",
                    updatedAt: 1,
                    ...named,
                });
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    dependsOn: [],
                    instructions: "x",
                    maxRepairRounds: 1,
                    nextRunAt: NOW + DAY_MS,
                    // Not recurring, so none of them counts toward the cap: they only crowd the call-identity lookup.
                    recurring: false,
                    status: "done",
                    title: `Other task ${String(index)}`,
                    updatedAt: 1,
                    ...named,
                });
            }
        });

        const reminder = { toolCallId: "call-shared", when: reminderIn(5) };

        expect(await statusOf(A, threadId, reminder)).toBe("created");

        vi.setSystemTime(NOW + CLAIM_LIFE_MS + MINUTE_MS);

        expect(await statusOf(A, threadId, reminder)).toBe("already_handled");
        const made = await rowsOf("triggers", A);

        expect(made.filter((row) => row.sourceThreadId === threadId)).toHaveLength(1);
    });

    it("still creates the same call id in another chat, and a different call in this one", async () => {
        await seedSettings(A, true);

        const first = await seedThread(A);
        const second = await seedThread(A);

        expect(await statusOf(A, first, { toolCallId: "call-shared", when: reminderIn(5) })).toBe("created");

        vi.setSystemTime(NOW + CLAIM_LIFE_MS + MINUTE_MS);

        expect(await statusOf(A, second, { toolCallId: "call-shared", when: reminderIn(9) })).toBe("created");
        expect(await statusOf(A, first, { toolCallId: "call-other", when: reminderIn(9) })).toBe("created");
        expect(await rowsOf("triggers", A)).toHaveLength(3);
    });
});

describe("createFollowUp redelivered after it created", () => {
    it("answers already_handled for the call that took the person to the cap, not a refusal that says nothing was created", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        for (let index = 0; index < MAX_AGENT_AUTOMATIONS - 1; index += 1) {
            expect(await statusOf(A, threadId, { when: reminderIn(index + 2) })).toBe("created");
        }

        // The tenth is approved and created; the same approval arrives again, now with the person AT the cap.
        const tenth = { toolCallId: "call-tenth", when: reminderIn(30) };

        expect(await statusOf(A, threadId, tenth)).toBe("created");
        expect(await statusOf(A, threadId, tenth)).toBe("already_handled");
        expect(await rowsOf("triggers", A)).toHaveLength(MAX_AGENT_AUTOMATIONS);

        // A different call is still refused by the cap.
        expect(await statusOf(A, threadId, { toolCallId: "call-eleventh", when: reminderIn(31) })).toBe("refused");
    });

    it("answers already_handled for a reminder whose time is now under a minute away", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const reminder = { toolCallId: "call-soon", when: at(2 * MINUTE_MS) };

        expect(await statusOf(A, threadId, reminder)).toBe("created");

        // The approval is redelivered 90 seconds later: the time is now 30 seconds away, which a NEW reminder could not be.
        vi.setSystemTime(NOW + 90_000);

        expect(await statusOf(A, threadId, reminder)).toBe("already_handled");
        expect(await statusOf(A, threadId, { toolCallId: "call-new", when: at(2 * MINUTE_MS) })).toBe("refused");
        expect(await rowsOf("triggers", A)).toHaveLength(1);
    });

    it("answers already_handled when a tainted summary was written after the follow-up was created", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);
        const call = { toolCallId: "call-summary" };

        expect(await statusOf(A, threadId, call)).toBe("created");

        await seedSummary(A, threadId, ["web"]);

        expect(await statusOf(A, threadId, call)).toBe("already_handled");
        expect(await statusOf(A, threadId, { toolCallId: "call-other" })).toBe("refused");
        expect(await rowsOf("triggers", A)).toHaveLength(1);
    });

    it("leaves no claim for a refused call, so a retry of the same call creates once the refusal is gone", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        for (let index = 0; index < MAX_AGENT_AUTOMATIONS; index += 1) {
            expect(await statusOf(A, threadId, { when: reminderIn(index + 2) })).toBe("created");
        }

        const retried = { toolCallId: "call-retried", when: reminderIn(40) };

        expect(await statusOf(A, threadId, retried)).toBe("refused");

        // The person deletes one; the same call, retried, creates, and only then is it handled.
        const [one] = await rowsOf("triggers", A);

        await harness.run(async (ctx: any) => {
            await ctx.db.delete("triggers", one._id);
        });

        expect(await statusOf(A, threadId, retried)).toBe("created");
        expect(await statusOf(A, threadId, retried)).toBe("already_handled");
    });
});

describe("the cap on agent-created follow-ups is counted with bounded reads", () => {
    const seedTriggers = async (userId: string, count: number, fields: Record<string, unknown>): Promise<void> => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("triggers", {
                    createdAt: 1,
                    enabled: false,
                    eventSource: { at: NOW + DAY_MS, kind: "time" },
                    model: "m",
                    name: `Trigger ${String(index)}`,
                    triggerCount: 0,
                    type: "event",
                    updatedAt: 1,
                    userId,
                    ...fields,
                });
            }
        });
    };

    it("counts the person's agent-created reminders behind hundreds of disabled and unrelated triggers", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        await seedTriggers(A, 250, {});
        await seedTriggers(A, 40, { enabled: true, type: "schedule" });

        for (let index = 0; index < MAX_AGENT_AUTOMATIONS; index += 1) {
            expect(await statusOf(A, threadId, { when: reminderIn(index + 2) })).toBe("created");
        }

        const eleventh = await create(A, threadId, { when: reminderIn(30) });

        expect(eleventh.status).toBe("refused");
        expect(eleventh.reason).toContain(String(MAX_AGENT_AUTOMATIONS));
    });

    const seedRecurringTasks = async (userId: string, count: number): Promise<void> => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("tasks", {
                    attemptCount: 0,
                    createdAt: 1,
                    cronExpression: "0 9 * * 1",
                    dependsOn: [],
                    instructions: "x",
                    maxRepairRounds: 1,
                    nextRunAt: NOW + DAY_MS,
                    recurring: true,
                    status: "todo",
                    title: `Task ${String(index)}`,
                    updatedAt: 1,
                    userId,
                });
            }
        });
    };

    it("is not moved by other people's recurring tasks: the read is scoped to the person, so their ceiling is never someone else's", async () => {
        await seedSettings(A, true);
        await seedSettings(B, true);

        const threadId = await seedThread(A);

        // Where several people share a database (the harness, a shard that is not one person's) another's rows must not count or crowd.
        await seedRecurringTasks(B, 150);

        expect(await statusOf(A, threadId, { cron: "0 8 * * 1", kind: "task", timezone: "UTC", when: undefined })).toBe("created");
        expect(await statusOf(A, threadId, { when: reminderIn(3) })).toBe("created");
    });

    it("treats a count that reaches its read ceiling as at the cap, and says no more than that", async () => {
        await seedSettings(A, true);

        const threadId = await seedThread(A);

        // More switched-on watchers than any person's own caps allow: the count cannot be trusted, so nothing more is created.
        await seedTriggers(A, 120, { enabled: true });

        const task = await create(A, threadId, { cron: "0 8 * * 1", kind: "task", timezone: "UTC", when: undefined });

        expect(task.status).toBe("refused");
        expect(task.reason).toContain(String(MAX_AGENT_AUTOMATIONS));
        expect(await rowsOf("tasks", A)).toHaveLength(0);
    });
});

describe("followUpOffered", () => {
    it("is true only with the setting on, in a chat that is the owner's alone", async () => {
        const threadId = await seedThread(A);

        expect(await offered(A, threadId)).toBe(false);

        await seedSettings(A, true);

        expect(await offered(A, threadId)).toBe(true);
        expect(await offered(B, threadId)).toBe(false);
        expect(await offered(A, await seedThread(A, { isTemporary: true }))).toBe(false);
        expect(await offered(A, await seedThread(A, { runner: "host" }))).toBe(false);
        expect(await offered(A, await seedThread(A, { tags: ["task"] }))).toBe(false);
    });

    it("is false for a guest (anonymous) account even with the setting on", async () => {
        users.set(A, { isAnonymous: true });
        await seedSettings(A, true);

        expect(await offered(A, await seedThread(A))).toBe(false);
    });

    it("is false once the setting is turned off again", async () => {
        await seedSettings(A, false);

        expect(await offered(A, await seedThread(A))).toBe(false);
    });
});
