/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * `/chat/start` with `clientMessageId`: a resend saves nothing twice and creates no second thread; it is answered with
 * the first send's ids. The claim, the thread creation, the save, the goal, the stream and the rows are real, and each
 * runs with no nested mutation (one would commit on its own); the runtime around the handler is faked as in
 * `http.guest-note.test.ts`.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { sweepClaimOwners } from "../gdpr/owner-sweep";
import { deleteAllForThreadIdAsync } from "../agent/threads";
import { createThreadWithInitialMessage, gateThreadActionHandler } from "./functions";
import { startGoal } from "./goals/internal";
import { runChatStart } from "./http";
import { enqueueJob } from "../lib/job-queue";
import { createRatelimit } from "../lib/rate-limiter";
import { applyRateLimit } from "../lib/rate-limiter-mutations";
import { chargeDailyLimitOnce } from "./daily-charge";
import {
    CHAT_START_CLAIM_TTL_MS,
    CHAT_START_LEASE_MS,
    CHAT_START_SCOPE,
    chatStartFingerprint,
    claimChatStart,
    recordStartSaved,
    recordStartTitlesScheduled,
    releaseChatStart,
    saveStartPrompt,
    savedStartOf,
    backfillStartClaimRoutesPage,
    dropStartClaimRoute,
    listStartClaimRoutesToOwner,
    eraseStartClaimsOfUser,
    listStartClaimRoutes,
} from "./start-claim";
import { createStreamWithMessage } from "./streaming";

const state = vi.hoisted(() => {
    return {
        /** What the thread's agent switch resolves the run's model to (`getRunAgentModel`), when the thread was switched. */
        agentModel: null as string | null,
        charges: 0,
        /** The next queue submission fails, once. */
        enqueueFails: false,
        /** Accounts whose erasure has finished: their user row is gone. */
        erasedUsers: new Set<string>(),
        /** What `startGoal` reads of the account: an anonymous one is refused a goal. */
        goalAccountAnonymous: false,
        /** The next goal start fails, once: the send dies between its save and its goal. */
        goalFails: false,
        /** The ids of every prompt the no-id path saved from the HTTP action. */
        legacySaves: 0,
        /** The thread this id names is locked just before its stream is made: a lock that lands after the send's gate. */
        lockBeforeStream: undefined as string | undefined,
        /** The next save of a prompt (into a thread, or with a new chat) fails, once: after the charge, before anything is saved. */
        saveFails: false,
        /** The references the HTTP scheduler was handed. */
        scheduled: [] as string[],
        /** What each scheduled job was handed, in the same order. */
        scheduledArgs: [] as Record<string, unknown>[],
        /** The next submission of this reference to the HTTP scheduler fails, once. */
        scheduleFails: undefined as string | undefined,
        sessionOrganizationId: null as string | null,
        /** How long the stream creation takes: the clock moves on by this before it runs. */
        streamDelayMs: 0,
        /** The next stream creation fails, once. */
        streamFails: false,
        userId: "owner-user",
    };
});

// `user` is a `.global()` (D1) table the in-memory harness cannot write: a goal's account is looked up here.
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getUser: async (_ctx: unknown, userId: string) =>
            // An erased account's user row is gone.
            state.erasedUsers.has(userId) ? null : { _id: userId, isAnonymous: state.goalAccountAnonymous },
    };
});
vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), DRAFT_SYNC: true };
});
vi.mock("../auth/lib/helper", () => {
    return {
        getCurrentUserInternal: async () => {
            return { _id: state.userId, isAnonymous: false };
        },
    };
});
// The collaborator's own pause check crosses to their shard: the harness is one database, answered by the same handlers.
vi.mock("../lib/cross-shard", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/cross-shard")>()),
        callOnShard: vi.fn(async () => {
            return { ownThread: true };
        }),
    };
});

vi.mock("../lib/thread-shard", () => {
    return { threadShardFor: async () => "shard" };
});
vi.mock("../lib/http-shard", () => {
    return { inShard: async (ctx: unknown, _shardKey: string, handler: (ctx: unknown) => Promise<unknown>) => await handler(ctx) };
});
vi.mock("../lib/job-queue", () => {
    return {
        enqueueJob: vi.fn(async () => {
            if (!state.enqueueFails) {
                return;
            }

            state.enqueueFails = false;

            throw new Error("the queue refused the run");
        }),
    };
});
// The real charge, against the real limiter: `state.charges` counts the units it actually took.
vi.mock("./lib/daily-limit", async (importOriginal) => {
    const original = await importOriginal<typeof import("./lib/daily-limit")>();

    return {
        ...original,
        chargeDailyLimit: async (...args: Parameters<typeof original.chargeDailyLimit>) => {
            const before = await textUnitsLeft();
            const result = await original.chargeDailyLimit(...args);

            state.charges += before - (await textUnitsLeft());

            return result;
        },
    };
});
vi.mock("../lib/http-scheduler", () => {
    return {
        httpScheduler: () => {
            return {
                runAfter: async (_delay: number, reference: { __lunoraRef: string }, args: Record<string, unknown>) => {
                    if (state.scheduleFails === reference.__lunoraRef) {
                        state.scheduleFails = undefined;

                        throw new Error("the scheduler refused the job");
                    }

                    state.scheduled.push(reference.__lunoraRef);
                    state.scheduledArgs.push(args);
                },
            };
        },
    };
});

/** The no-id path's save, writing a real row in the transaction it is handed. */
const fakeAgent = {
    // The sender as `agent.saveMessage` passes it on (`addMessagesHandler`).
    saveMessage: async (ctx: any, args: { message: unknown; threadId: string; userId?: string }) => {
        const messageId = await ctx.db.insert("messages", {
            message: args.message,
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "",
            threadId: args.threadId,
            tool: false,
            ...(args.userId !== undefined && { userId: args.userId }),
        });

        return { messageId };
    },
};

// The no-id path saves from the HTTP action, through a harness transaction of its own.
vi.mock("./lib/get-agent", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/get-agent")>()),
        default: async () => {
            return {
                saveMessage: async (_ctx: unknown, args: { message: unknown; threadId: string; userId?: string }) => {
                    state.legacySaves += 1;

                    return await harness.run(async (ctx: any) => await fakeAgent.saveMessage(ctx, args));
                },
            };
        },
    };
});

const OWNER = "owner-user";
const MODEL = "openai/gpt-4.1-mini";

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body);

/** A mutation's ctx that refuses a nested mutation: it would be a separate transaction, so the save would not be atomic. */
const withoutNestedMutations = (ctx: any): any =>
    Object.assign(Object.create(ctx), {
        runMutation: async () => {
            throw new Error("a nested mutation commits on its own");
        },
    });

const failSaveOnce = (): void => {
    if (!state.saveFails) {
        return;
    }

    state.saveFails = false;

    throw new Error("the prompt could not be saved");
};

/** What is left of the caller's daily text quota (free tier). */
const textUnitsLeft = async (): Promise<number> => {
    const { remaining } = (await run(async (ctx) => await createRatelimit("chat/dailyText:free", ctx.db as never).getRemaining(state.userId))) as {
        remaining: number;
    };

    return remaining;
};

const { pauseScopeForSend } = await import("./pause-scope");

const HANDLERS: Record<string, (args: any) => Promise<unknown>> = {
    "agent_agent_switch:getRunAgentModel": async () => state.agentModel,
    "agent_threads:getThreadInternal": async (args) => await run(async (ctx) => await ctx.db.get("threads", args.threadId)),
    // The caller's sign-in is a valid session in the personal space.
    "auth_session_organization:getSessionOrganizationForCap": async () => {
        return { organizationId: state.sessionOrganizationId };
    },
    "chat_daily_charge:chargeDailyLimitOnce": async (args) => await run(async (ctx) => await ctx.runMutation(chargeDailyLimitOnce, args)),
    "chat_functions:createThreadWithInitialMessage": async (args) => {
        failSaveOnce();

        return await run(async (ctx) => await (createThreadWithInitialMessage as any).handler(withoutNestedMutations(ctx), args));
    },
    "chat_functions:gateThreadAction": async (args) => await run(async (ctx) => await gateThreadActionHandler(ctx, args)),
    "chat_functions:ownerRequestOpenFor": async () => false,
    "chat_goals_internal:startGoal": async (args) => {
        if (state.goalFails) {
            state.goalFails = false;

            throw new Error("the goal could not be started");
        }

        return await run(async (ctx) => await (startGoal as any).handler(withoutNestedMutations(ctx), args));
    },
    "chat_pause_scope:pauseScopeForSend": async (args) => await run(async (ctx) => await ctx.runQuery(pauseScopeForSend, args)),
    "chat_start_claim:claimChatStart": async (args) => await run(async (ctx) => await ctx.runMutation(claimChatStart, args)),
    "chat_start_claim:recordStartTitlesScheduled": async (args) => await run(async (ctx) => await ctx.runMutation(recordStartTitlesScheduled, args)),
    "chat_start_claim:releaseChatStart": async (args) => await run(async (ctx) => await ctx.runMutation(releaseChatStart, args)),
    "chat_start_claim:saveStartPrompt": async (args) => {
        failSaveOnce();

        return await run(async (ctx) => await (saveStartPrompt as any).handler(withoutNestedMutations(ctx), args));
    },
    "chat_streaming:createStreamWithMessage": async (args) => {
        vi.setSystemTime(Date.now() + state.streamDelayMs);

        if (state.streamFails) {
            state.streamFails = false;

            throw new Error("the stream could not be made");
        }

        if (state.lockBeforeStream !== undefined) {
            const locked = state.lockBeforeStream;

            state.lockBeforeStream = undefined;
            await run(async (ctx) => await ctx.db.patch("threads", locked, { lockedAt: Date.now() }));
        }

        return await run(async (ctx) => await (createStreamWithMessage as any).handler(withoutNestedMutations(ctx), args));
    },
    "lib_rate_limiter_mutations:applyRateLimit": async (args) => await run(async (ctx) => await ctx.runMutation(applyRateLimit, args)),
};

const fakeContext = (): any => {
    const call = async (reference: { __lunoraRef: string }, args: unknown) => await (HANDLERS[reference.__lunoraRef]?.(args) ?? null);

    return {
        auth: {
            getIdentity: async () => {
                return { sessionId: "session-1" };
            },
        },
        runMutation: call,
        runQuery: call,
    };
};

const send = async (body: Record<string, unknown>): Promise<{ json: any; status: number }> => {
    const response = await runChatStart(fakeContext(), { model: MODEL, prompt: "hello", ...body } as never, "secret");

    return { json: await response.json(), status: response.status };
};

const countRows = async (table: "messages" | "persistentStreams" | "startClaimRoutes" | "threadGoals" | "threads") =>
    await run(async (ctx) => (await ctx.db[table].findMany({})).page.length);

/** What the send's claim recorded. */
const startRecord = async (clientMessageId: string): Promise<{ goalId?: string; messageId?: string; streamId?: string; threadId?: string }> =>
    await run(async (ctx) => {
        const rows = await ctx.db.query("idempotencyClaims").collect();
        const row = rows.find(
            (claim: { key: string; scope: string }) => claim.scope === CHAT_START_SCOPE && claim.key === `${state.userId}:${clientMessageId}`,
        );

        return JSON.parse(row.result);
    });

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 0, 15, 12));
    state.agentModel = null;
    state.charges = 0;
    state.enqueueFails = false;
    state.goalAccountAnonymous = false;
    state.goalFails = false;
    state.legacySaves = 0;
    state.scheduled.length = 0;
    state.scheduledArgs.length = 0;
    state.scheduleFails = undefined;
    state.sessionOrganizationId = null;
    state.saveFails = false;
    state.streamDelayMs = 0;
    state.streamFails = false;
    vi.mocked(enqueueJob).mockClear();
    state.userId = OWNER;
    harness = lunoraTest(schema as never);
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { model: MODEL, status: "active", title: "T", userId: OWNER }));
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

const LOCKED_ERROR = /locked/iu;

describe("a send written as a draft that other devices show", () => {
    const draftOf = async (draftId: string): Promise<Record<string, unknown> | null> =>
        await run(async (ctx) => await ctx.db.composerDrafts.findFirst({ where: { draftId } }));
    const insertDraft = async (slot: string, userId = OWNER): Promise<void> => {
        await run(async (ctx) => {
            await ctx.db.insert("userSettings", { draftSyncEnabled: true, userId });
            await ctx.db.insert("composerDrafts", {
                draftId: "the-draft",
                expiresOn: Date.now() + 1e9,
                revision: 7,
                saveId: "save-seven",
                slot,
                state: "open",
                text: "v1:ciphertext",
                updatedAt: 1,
                userId,
            });
        });
    };

    it.each([
        ["an existing chat, without a client id too", async () => await send({ draft: { id: "the-draft", revision: 7 }, threadId })],
        ["a new chat", async () => await send({ clientMessageId: "with-draft", draft: { id: "the-draft", revision: 7 } })],
    ])("ends it with the save in %s", async (_name, sendIt) => {
        await insertDraft(threadId);

        await expect(sendIt()).resolves.toMatchObject({ status: 200 });
        await expect(draftOf("the-draft")).resolves.toMatchObject({ endedAs: "sent", state: "ended" });
        expect(await draftOf("the-draft")).not.toHaveProperty("text");
    });

    it("leaves it when the save fails, and ends it with the resend, whatever that knows of it by then", async () => {
        await insertDraft(threadId);
        state.saveFails = true;

        await expect(send({ clientMessageId: "fails-once", draft: { id: "the-draft", revision: 6 }, threadId })).rejects.toThrow("could not be saved");
        await expect(draftOf("the-draft")).resolves.toMatchObject({ state: "open", text: "v1:ciphertext" });

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS + 1);
        await expect(send({ clientMessageId: "fails-once", draft: { id: "the-draft", revision: 7 }, threadId })).resolves.toMatchObject({ status: 200 });
        await expect(draftOf("the-draft")).resolves.toMatchObject({ state: "ended" });
    });

    it("goes out all the same when what it says of the draft cannot be read", async () => {
        await insertDraft(threadId);

        for (const draft of ["the-draft", { id: 7 }, { id: "a b" }, null]) {
            await expect(send({ draft, threadId })).resolves.toMatchObject({ status: 200 });
        }

        await expect(draftOf("the-draft")).resolves.toMatchObject({ state: "open" });
    });
});

describe("/chat/start with clientMessageId", () => {
    it("saves a resend into an existing thread once and answers it with the first send's ids and a token for its stream", async () => {
        const first = await send({ clientMessageId: "send-1", threadId });
        const second = await send({ clientMessageId: "send-1", threadId });

        expect(first.status).toBe(200);
        expect(first.json).not.toHaveProperty("duplicate");
        expect(second.status).toBe(200);
        expect(second.json).toMatchObject({
            duplicate: true,
            messageId: first.json.messageId,
            streamId: first.json.streamId,
            streaming: true,
            streamToken: expect.any(String),
            threadId,
        });
        expect(await countRows("messages")).toBe(1);
        expect(state.charges).toBe(1);

        // The stream row and the claim's record of it are the same stream, written by the real `createStreamWithMessage`.
        const stream = await run(async (ctx) => await ctx.db.get("persistentStreams", first.json.streamId));

        expect(stream).toMatchObject({ messageId: first.json.messageId, status: "pending", threadId });
        expect(await startRecord("send-1")).toMatchObject({ messageId: first.json.messageId, streamId: first.json.streamId, threadId });
        expect(await countRows("persistentStreams")).toBe(1);
    });

    it("creates one thread for a resend of a new chat's first message", async () => {
        const first = await send({ clientMessageId: "new-chat" });
        const second = await send({ clientMessageId: "new-chat" });

        expect(second.json).toMatchObject({ duplicate: true, messageId: first.json.messageId, threadId: first.json.threadId });
        expect(await countRows("threads")).toBe(2);
        expect(await countRows("messages")).toBe(1);
    });

    it("saves one message when the same send arrives twice at once, and answers the other from the first", async () => {
        const responses = await Promise.all([send({ clientMessageId: "twice", threadId }), send({ clientMessageId: "twice", threadId })]);
        // The other is told the send is under way, or, once the first finished, answered with its ids.
        const fresh = responses.filter((response) => response.status === 200 && response.json.duplicate !== true);
        const other = responses.find((response) => !fresh.includes(response));

        expect(fresh).toHaveLength(1);
        expect(other?.status === 409 ? other.json.error : other?.json.messageId).toBe(
            other?.status === 409 ? "CHAT_START_IN_PROGRESS" : fresh[0]?.json.messageId,
        );
        expect(await countRows("messages")).toBe(1);
        expect(state.charges).toBe(1);
    });

    it("saves a collaborator's prompt in a shared chat under the collaborator, with a client id or without", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "collaborator" }),
        );
        state.userId = "collaborator";

        const claimed = await send({ clientMessageId: "shared-chat", threadId });
        const plain = await send({ prompt: "and again", threadId });
        const senders = await run(async (ctx) => {
            const rows = await ctx.db.query("messages").collect();

            return [claimed, plain].map((response) => rows.find((row: { _id: string }) => row._id === response.json.messageId)?.userId);
        });

        expect([claimed.status, plain.status]).toStrictEqual([200, 200]);
        expect(senders).toStrictEqual(["collaborator", "collaborator"]);
    });

    it("keeps one user's id apart from another's", async () => {
        await send({ clientMessageId: "shared-id" });
        state.userId = "other-user";

        const other = await send({ clientMessageId: "shared-id" });

        expect(other.json).not.toHaveProperty("duplicate");
        expect(await countRows("messages")).toBe(2);
    });

    it("takes over a send that died before its save, and refuses the dead send's late save", async () => {
        const fingerprint = await chatStartFingerprint({ contentType: "text", prompt: "hello", settings: { model: MODEL }, threadId });
        const dead = await run(async (ctx) => await ctx.runMutation(claimChatStart, { clientMessageId: "dead", fingerprint, streams: true, userId: OWNER }));

        expect((await send({ clientMessageId: "dead", threadId })).status).toBe(409);

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        expect((await send({ clientMessageId: "dead", threadId })).json).not.toHaveProperty("duplicate");
        await expect(
            run(async (ctx) => await ctx.runMutation(saveStartPrompt, { claim: dead.claim, messageContent: [], model: MODEL, threadId, userId: OWNER })),
        ).rejects.toMatchObject({ code: "CONFLICT", message: "This message was already sent." });
        expect(await countRows("messages")).toBe(1);
    });

    it("makes the stream of a send that saved its prompt but died before its stream, without saving or charging again", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "half", threadId })).rejects.toThrow("the stream could not be made");
        expect((await send({ clientMessageId: "half", threadId })).status).toBe(409);

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "half", threadId });
        const again = await send({ clientMessageId: "half", threadId });

        expect(resumed.status).toBe(200);
        expect(resumed.json.streamId).toEqual(expect.any(String));
        expect(again.json).toMatchObject({ duplicate: true, messageId: resumed.json.messageId, streamId: resumed.json.streamId });
        expect(await countRows("messages")).toBe(1);
        expect(state.charges).toBe(1);
        expect(await startRecord("half")).toMatchObject({ streamId: resumed.json.streamId });
        expect(await countRows("persistentStreams")).toBe(1);
    });

    it("runs the goal a resumed send's first try started, and starts no second one", async () => {
        state.streamFails = true;

        const goal = { goal: { text: "Ship the report" }, prompt: "Make the report" };

        await expect(send({ clientMessageId: "goal", threadId, ...goal })).rejects.toThrow("the stream could not be made");

        const [firstGoal] = await run(async (ctx) => await ctx.db.query("threadGoals").collect());

        expect(firstGoal).toMatchObject({ status: "active" });

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "goal", threadId, ...goal });

        expect(resumed.status).toBe(200);
        expect(await countRows("threadGoals")).toBe(1);
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", firstGoal._id))).toMatchObject({ status: "active" });
        expect(await startRecord("goal")).toMatchObject({ goalId: firstGoal._id, streamId: resumed.json.streamId });
    });

    it("leaves a goal a later message started running when it resumes an older send, and still ends one started before it", async () => {
        const goal = async (clientMessageId: string): Promise<string> => {
            expect((await send({ clientMessageId, goal: { text: "Ship the report" }, prompt: `Goal ${clientMessageId}`, threadId })).status).toBe(200);

            const goals = await run(async (ctx) => await ctx.db.query("threadGoals").collect());

            return goals.at(-1)._id;
        };

        const olderGoal = await goal("older-goal");

        vi.setSystemTime(Date.now() + 1000);
        state.streamFails = true;
        await expect(send({ clientMessageId: "older", threadId })).rejects.toThrow("the stream could not be made");
        vi.setSystemTime(Date.now() + 1000);

        // A goal another message started while the older send lay dead: it ends the goal before it, and runs.
        const newerGoal = await goal("newer-goal");

        expect(await run(async (ctx) => await ctx.db.get("threadGoals", olderGoal))).toMatchObject({ status: "stopped", stopReason: "superseded" });

        // The older send's goal-less stream would have ended a goal before its prompt, never a later one: the earlier goal is active again to check both.
        await run(async (ctx) => await ctx.db.patch("threadGoals", olderGoal, { status: "active" }));
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        expect((await send({ clientMessageId: "older", threadId })).status).toBe(200);
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", newerGoal))).toMatchObject({ status: "active" });
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", olderGoal))).toMatchObject({ status: "stopped", stopReason: "superseded" });
    });

    it("ends the goal of a prompt saved in the same millisecond as a newer send's", async () => {
        expect((await send({ clientMessageId: "tie-goal", goal: { text: "Ship the report" }, prompt: "Make the report", threadId })).status).toBe(200);

        const [goal] = await run(async (ctx) => await ctx.db.query("threadGoals").collect());

        // No clock moved: the goal and the next prompt carry the same millisecond.
        expect((await send({ clientMessageId: "tie-next", threadId })).status).toBe(200);
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", goal._id))).toMatchObject({ status: "stopped", stopReason: "superseded" });
    });

    it("ends an older prompt's goal that started after a newer send saved its prompt", async () => {
        const olderGoal = { goal: { text: "Ship the report" }, prompt: "Make the report" };

        state.goalFails = true;
        await expect(send({ clientMessageId: "older-goal", threadId, ...olderGoal })).rejects.toThrow("the goal could not be started");
        vi.setSystemTime(Date.now() + 1000);
        state.streamFails = true;
        await expect(send({ clientMessageId: "newer", threadId })).rejects.toThrow("the stream could not be made");
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        // The older send's goal starts now, after the newer prompt was saved, and runs until the newer send's stream.
        expect((await send({ clientMessageId: "older-goal", threadId, ...olderGoal })).status).toBe(200);

        const { goalId } = await startRecord("older-goal");

        expect(await run(async (ctx) => await ctx.db.get("threadGoals", goalId))).toMatchObject({ status: "active" });
        expect((await send({ clientMessageId: "newer", threadId })).status).toBe(200);
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", goalId))).toMatchObject({ status: "stopped", stopReason: "superseded" });
    });

    it("leaves a later prompt's goal running when it resumes an older goal send, and starts no second active goal", async () => {
        state.goalFails = true;
        await expect(send({ clientMessageId: "older-goal", goal: { text: "Ship the report" }, prompt: "Make the report", threadId })).rejects.toThrow(
            "the goal could not be started",
        );
        vi.setSystemTime(Date.now() + 1000);
        expect((await send({ clientMessageId: "newer-goal", goal: { text: "Ship the slides" }, prompt: "Make the slides", threadId })).status).toBe(200);

        const [newerGoal] = await run(async (ctx) => await ctx.db.query("threadGoals").collect());

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "older-goal", goal: { text: "Ship the report" }, prompt: "Make the report", threadId });

        // The older prompt is answered as an ordinary turn: its goal is not started beside the later one.
        expect(resumed.status).toBe(200);
        expect(await run(async (ctx) => await ctx.db.get("threadGoals", newerGoal._id))).toMatchObject({ status: "active" });
        expect(await countRows("threadGoals")).toBe(1);
        expect(await startRecord("older-goal")).toMatchObject({ streamId: resumed.json.streamId });
        expect((await startRecord("older-goal")).goalId).toBeUndefined();
    });

    it("renews the claim's expiry when it resumes a send late in its day, so the stream it makes still finds the claim", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "late", threadId })).rejects.toThrow("the stream could not be made");

        // Resumed a second before the claim expires; making the stream takes two.
        vi.setSystemTime(Date.now() + CHAT_START_CLAIM_TTL_MS - 1000);
        state.streamDelayMs = 2000;

        const resumed = await send({ clientMessageId: "late", threadId });

        expect(resumed.status).toBe(200);
        expect(await startRecord("late")).toMatchObject({ messageId: resumed.json.messageId, streamId: resumed.json.streamId });
        expect(await countRows("messages")).toBe(1);
    });

    it("refuses a resend that would still start its run while the person is paused, and answers a finished one as a duplicate", async () => {
        const done = await send({ clientMessageId: "done", threadId });

        state.streamFails = true;
        await expect(send({ clientMessageId: "unstarted", threadId })).rejects.toThrow("the stream could not be made");
        await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: 1, userId: OWNER }));
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "unstarted", threadId });
        const duplicate = await send({ clientMessageId: "done", threadId });

        expect(resumed).toMatchObject({ json: { code: "PAUSED" }, status: 409 });
        expect(duplicate).toMatchObject({ json: { duplicate: true, messageId: done.json.messageId }, status: 200 });
    });

    it("refuses `regenerate` on a resend before its claim, so it cannot resume a run past the pause check of someone else's chat", async () => {
        state.streamFails = true;
        await expect(send({ clientMessageId: "unstarted", threadId })).rejects.toThrow("the stream could not be made");
        // The chat is now another account's, as to a collaborator, and that owner has paused.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { userId: "someone-else" }));
        await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: 1, userId: "someone-else" }));
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "unstarted", parentId: "k57a1b2c3d4e5f6g7h8j9k0m1n2p3q4r", regenerate: true, threadId });

        expect(resumed).toEqual({ json: { error: "Invalid clientMessageId" }, status: 400 });
        expect(await countRows("persistentStreams")).toBe(0);
        expect(await countRows("messages")).toBe(1);
    });

    it("answers a resend of a saved send with its first ids after the claim window, and saves nothing again", async () => {
        const first = await send({ clientMessageId: "old-send", threadId });

        // Past the day a client's retries were first expected in: the app may still hold the prompt in memory.
        vi.setSystemTime(Date.now() + CHAT_START_CLAIM_TTL_MS + 60_000);

        const second = await send({ clientMessageId: "old-send", threadId });

        expect(second.status).toBe(200);
        expect(second.json).toMatchObject({ duplicate: true, messageId: first.json.messageId, threadId });
        expect(await countRows("messages")).toBe(1);
        expect(state.charges).toBe(1);
    });

    it("runs a resumed send on the model its first try saved its prompt with, though the thread's agent changed since", async () => {
        const OTHER_MODEL = "anthropic/claude-haiku-4.5";

        state.streamFails = true;
        await expect(send({ clientMessageId: "switched", threadId })).rejects.toThrow("the stream could not be made");

        // The thread was switched to another agent while the send lay dead.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeAgent: { kind: "model", model: OTHER_MODEL } }));
        state.agentModel = OTHER_MODEL;
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resumed = await send({ clientMessageId: "switched", threadId });

        expect(resumed.status).toBe(200);
        expect(await run(async (ctx) => await ctx.db.get("persistentStreams", resumed.json.streamId))).toMatchObject({ streamingConfig: { model: MODEL } });
        expect(vi.mocked(enqueueJob).mock.calls.at(-1)?.[1]).toMatchObject({ streamId: resumed.json.streamId, streamingConfig: { model: MODEL } });
    });

    it("answers every resend of a send whose goal was refused after its save with that refusal, and never runs it", async () => {
        const goalSend = { clientMessageId: "refused-goal", goal: { text: "Ship the report" }, prompt: "Make the report", threadId };

        state.goalAccountAnonymous = true;

        const refused = await send(goalSend);

        expect(refused.status).toBe(400);

        // At once, and after the lease once the account may run goals: the same refusal, no stream and no second charge.
        expect(await send(goalSend)).toStrictEqual(refused);
        state.goalAccountAnonymous = false;
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);
        expect(await send(goalSend)).toStrictEqual(refused);
        expect(await countRows("persistentStreams")).toBe(0);
        expect(await countRows("threadGoals")).toBe(0);
        expect(await countRows("messages")).toBe(1);
        expect(state.charges).toBe(1);
    });

    it("charges one quota unit for a send whose save failed after its charge, however often it is retried", async () => {
        for (const [clientMessageId, target] of [
            ["save-fails-in-thread", { threadId }],
            ["save-fails-new-chat", {}],
        ] as const) {
            const { charges } = state;

            state.saveFails = true;
            await expect(send({ clientMessageId, ...target })).rejects.toThrow("the prompt could not be saved");

            const retried = await send({ clientMessageId, ...target });
            const again = await send({ clientMessageId, ...target });

            expect(retried.status).toBe(200);
            expect(again.json).toMatchObject({ duplicate: true, messageId: retried.json.messageId });
            expect(state.charges - charges).toBe(1);
        }

        expect(await countRows("messages")).toBe(2);

        // The same id on another prompt is refused by the send's claim, before any charge.
        const { charges } = state;

        expect((await send({ clientMessageId: "save-fails-in-thread", prompt: "something else", threadId })).status).toBe(422);
        expect(state.charges).toBe(charges);
    });

    it("refuses the same id on a different send, and never answers it with the first send's thread", async () => {
        const first = await send({ clientMessageId: "reused", threadId });

        // Another prompt, the same one with no thread (which would mint a token for a thread this request never gated), or
        // the same prompt with another page attached or another setting, which the first send's run would not have used.
        for (const body of [
            { prompt: "something else", threadId },
            {},
            { pageContext: { text: "Another page", title: "Page", url: "https://example.com/" }, threadId },
            { searchMode: "research", threadId },
        ]) {
            const reused = await send({ clientMessageId: "reused", ...body });

            expect(reused.status).toBe(422);
            expect(reused.json).toStrictEqual({ error: "CLIENT_MESSAGE_ID_REUSED", message: expect.any(String) });
        }

        expect((await send({ clientMessageId: "reused", threadId })).json).toMatchObject({ duplicate: true, messageId: first.json.messageId });
        expect(await countRows("messages")).toBe(1);

        // A goal's round cap, with the same goal text.
        expect((await send({ clientMessageId: "goal-cap", goal: { maxRounds: 5, text: "Ship it" }, threadId })).status).toBe(200);
        expect((await send({ clientMessageId: "goal-cap", goal: { maxRounds: 3, text: "Ship it" }, threadId })).status).toBe(422);
    });

    it("queues the run again on a resend when the first send recorded its stream but its queue submission failed", async () => {
        state.enqueueFails = true;

        await expect(send({ clientMessageId: "unqueued", threadId })).rejects.toThrow("the queue refused the run");
        expect(enqueueJob).toHaveBeenCalledTimes(1);

        const resent = await send({ clientMessageId: "unqueued", threadId });

        expect(resent.json).toMatchObject({ duplicate: true, streamId: expect.any(String) });
        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(vi.mocked(enqueueJob).mock.calls[1]?.[1]).toMatchObject({ messageId: resent.json.messageId, streamId: resent.json.streamId, threadId });
        expect(await countRows("messages")).toBe(1);
    });

    it("schedules a new chat's title and category once when a resend recovers a run whose queue submission failed", async () => {
        state.enqueueFails = true;

        await expect(send({ clientMessageId: "unqueued-chat" })).rejects.toThrow("the queue refused the run");
        expect(state.scheduled).toStrictEqual([]);

        const recovered = await send({ clientMessageId: "unqueued-chat" });

        expect(recovered.json).toMatchObject({ duplicate: true, streamId: expect.any(String) });
        expect(state.scheduled.toSorted((left, right) => left.localeCompare(right, "en"))).toStrictEqual([
            "chat_functions:createCategoryChat",
            "chat_functions:createTitleChat",
        ]);

        // The run still waits for the queue: another resend queues it again, but schedules no second paid title or category.
        expect((await send({ clientMessageId: "unqueued-chat" })).json).toMatchObject({ duplicate: true });
        expect(enqueueJob).toHaveBeenCalledTimes(3);
        expect(state.scheduled).toHaveLength(2);
    });

    it("hands the title jobs to the next resend when the recovering one could not schedule them all", async () => {
        state.enqueueFails = true;

        await expect(send({ clientMessageId: "unscheduled-chat" })).rejects.toThrow("the queue refused the run");

        // The recovering resend queues the run, but the scheduler refuses the category job.
        state.scheduleFails = "chat_functions:createCategoryChat";
        expect((await send({ clientMessageId: "unscheduled-chat" })).json).toMatchObject({ duplicate: true });
        expect(state.scheduled).toStrictEqual(["chat_functions:createTitleChat"]);

        // The next resend schedules the category only, keyed by the prompt; the one after schedules nothing.
        const resent = await send({ clientMessageId: "unscheduled-chat" });

        expect(state.scheduled).toStrictEqual(["chat_functions:createTitleChat", "chat_functions:createCategoryChat"]);
        expect(state.scheduledArgs[1]).toMatchObject({ promptId: resent.json.messageId });

        await send({ clientMessageId: "unscheduled-chat" });
        expect(state.scheduled).toHaveLength(2);
    });

    it("schedules only the title job on the next resend when the first try scheduled its category but not its title", async () => {
        state.scheduleFails = "chat_functions:createTitleChat";

        const first = await send({ clientMessageId: "untitled-only" });

        expect(state.scheduled).toStrictEqual(["chat_functions:createCategoryChat"]);

        // The category was scheduled and recorded: the resend submits the title alone, under the prompt's billing key.
        expect((await send({ clientMessageId: "untitled-only" })).json).toMatchObject({ duplicate: true });
        expect(state.scheduled).toStrictEqual(["chat_functions:createCategoryChat", "chat_functions:createTitleChat"]);
        expect(state.scheduledArgs[1]).toMatchObject({ jobId: first.json.messageId });

        await send({ clientMessageId: "untitled-only" });
        expect(state.scheduled).toHaveLength(2);
    });

    it("keys every category job two concurrent resends schedule by the one saved prompt", async () => {
        state.enqueueFails = true;

        await expect(send({ clientMessageId: "concurrent-resends" })).rejects.toThrow("the queue refused the run");

        // Both arrive before either records its jobs: each may schedule the category, and `createCategoryChat` admits one model call per prompt.
        const resends = await Promise.all([send({ clientMessageId: "concurrent-resends" }), send({ clientMessageId: "concurrent-resends" })]);
        const categoryJobs = state.scheduledArgs.filter((_args, index) => state.scheduled[index] === "chat_functions:createCategoryChat");

        expect(resends.map((resent) => resent.json.duplicate)).toStrictEqual([true, true]);
        expect(categoryJobs.length).toBeGreaterThan(0);
        expect(new Set(categoryJobs.map((job) => job.promptId))).toStrictEqual(new Set([resends[0].json.messageId]));
    });

    it("hands the title and category jobs the organization the send came from, and none from a personal one", async () => {
        const jobArgs = (name: string) => state.scheduledArgs.find((_args, index) => state.scheduled[index] === name);

        await send({ clientMessageId: "personal-send" });
        expect(jobArgs("chat_functions:createTitleChat")).not.toHaveProperty("organizationId");

        state.scheduled.length = 0;
        state.scheduledArgs.length = 0;
        state.sessionOrganizationId = "org-1";
        await send({ clientMessageId: "org-send" });

        expect(jobArgs("chat_functions:createTitleChat")).toMatchObject({ organizationId: "org-1" });
        expect(jobArgs("chat_functions:createCategoryChat")).toMatchObject({ organizationId: "org-1" });
    });

    it("schedules no title jobs on a resend of a send whose first try scheduled them, though its run still waits", async () => {
        const first = await send({ clientMessageId: "titled" });

        expect(state.scheduled.toSorted((left, right) => left.localeCompare(right, "en"))).toStrictEqual([
            "chat_functions:createCategoryChat",
            "chat_functions:createTitleChat",
        ]);
        expect(state.scheduledArgs.find((_args, index) => state.scheduled[index] === "chat_functions:createTitleChat")).toMatchObject({
            jobId: first.json.messageId,
        });
        // The category job is keyed by the prompt too, so a second delivery of it never calls the model (`createCategoryChat`).
        expect(state.scheduledArgs.find((_args, index) => state.scheduled[index] === "chat_functions:createCategoryChat")).toMatchObject({
            promptId: first.json.messageId,
        });

        // No worker took the run yet: the resend queues it again, and schedules no second title or category.
        expect((await send({ clientMessageId: "titled" })).json).toMatchObject({ duplicate: true });
        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(state.scheduled).toHaveLength(2);
    });

    it("hands a resend the title jobs a recovery could not schedule, though a worker took the run since", async () => {
        state.enqueueFails = true;

        await expect(send({ clientMessageId: "claimed-run" })).rejects.toThrow("the queue refused the run");

        // The recovering resend queues the run, but the scheduler refuses the category job.
        state.scheduleFails = "chat_functions:createCategoryChat";

        const recovered = await send({ clientMessageId: "claimed-run" });

        expect(state.scheduled).toStrictEqual(["chat_functions:createTitleChat"]);

        // A worker claims the stream before the next resend.
        await run(async (ctx) => await ctx.db.patch("persistentStreams", recovered.json.streamId, { runClaimedAt: Date.now(), status: "streaming" }));

        expect((await send({ clientMessageId: "claimed-run" })).json).toMatchObject({ duplicate: true });
        // The run is not queued a third time; the missing category job is scheduled, keyed by the prompt.
        expect(enqueueJob).toHaveBeenCalledTimes(2);
        expect(state.scheduled).toStrictEqual(["chat_functions:createTitleChat", "chat_functions:createCategoryChat"]);
        expect(state.scheduledArgs[1]).toMatchObject({ promptId: recovered.json.messageId });

        await send({ clientMessageId: "claimed-run" });
        expect(state.scheduled).toHaveLength(2);
    });

    it("schedules a new chat's title when it resumes the send that died before its stream", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "untitled" })).rejects.toThrow("the stream could not be made");
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        expect((await send({ clientMessageId: "untitled" })).status).toBe(200);
        expect(state.scheduled).toContain("chat_functions:createTitleChat");
        expect(await countRows("threads")).toBe(2);
    });

    it("refuses a resend of a new chat's saved send once that chat is locked, and makes no stream for it", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "locked-later" })).rejects.toThrow("the stream could not be made");

        // The new chat is the thread the first try saved its prompt in; the owner locks it before the resend.
        await run(async (ctx) => {
            const created = (await ctx.db.query("threads").collect()).find((thread: { _id: string }) => thread._id !== threadId);

            await ctx.db.patch("threads", created._id, { lockedAt: Date.now() });
        });
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        const resent = await send({ clientMessageId: "locked-later" });

        expect(resent.status).toBe(403);
        expect(await countRows("persistentStreams")).toBe(0);
    });

    it("takes nothing over for a refused resend, so an unlock right after is not told the send is in progress", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "locked-lease" })).rejects.toThrow("the stream could not be made");

        const created = await run(async (ctx) => {
            const row = (await ctx.db.query("threads").collect()).find((thread: { _id: string }) => thread._id !== threadId);

            await ctx.db.patch("threads", row._id, { lockedAt: Date.now() });

            return row._id;
        });

        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);
        expect((await send({ clientMessageId: "locked-lease" })).status).toBe(403);

        // The owner unlocks at once: the refused resend left no lease behind.
        await run(async (ctx) => {
            await ctx.db.patch("threads", created, { lockedAt: null });
        });

        expect((await send({ clientMessageId: "locked-lease" })).status).toBe(200);
    });

    it("refuses a resend of a new chat's saved send once that chat is in the trash", async () => {
        state.streamFails = true;

        await expect(send({ clientMessageId: "trashed" })).rejects.toThrow("the stream could not be made");
        await run(async (ctx) => {
            const row = (await ctx.db.query("threads").collect()).find((thread: { _id: string }) => thread._id !== threadId);

            await ctx.db.patch("threads", row._id, { deleted: true, deletedAt: Date.now() });
        });
        vi.setSystemTime(Date.now() + CHAT_START_LEASE_MS);

        expect((await send({ clientMessageId: "trashed" })).status).toBe(404);
        expect(await countRows("persistentStreams")).toBe(0);
    });

    it("refuses to make a stream for a claimed send when a lock landed after its gate passed", async () => {
        const first = await send({ clientMessageId: "lock-race", threadId });
        const claim = { claimedAt: 1, key: "unused" };

        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { lockedAt: Date.now() });
        });

        await expect(
            run(
                async (ctx) =>
                    await (createStreamWithMessage as any).handler(withoutNestedMutations(ctx), {
                        messageId: first.json.messageId,
                        startClaim: claim,
                        streamingConfig: { contentType: "text", model: MODEL },
                        threadId,
                        userId: OWNER,
                    }),
            ),
        ).rejects.toThrow(LOCKED_ERROR);
        expect(await countRows("persistentStreams")).toBe(1);
    });

    it("drops a deleted chat's saved ids but keeps its claim, so a resend after the delete creates nothing", async () => {
        const otherThread = await run(async (ctx) => await ctx.db.insert("threads", { model: MODEL, status: "active", title: "Other", userId: OWNER }));
        const created = await send({ clientMessageId: "doomed-new" });

        await send({ clientMessageId: "kept", threadId: otherThread });

        const claims = async (): Promise<Record<string, { result?: string; threadId?: string | null }>> =>
            await run(async (ctx) =>
                Object.fromEntries(
                    (await ctx.db.query("idempotencyClaims").collect())
                        .filter((claim: { scope: string }) => claim.scope === CHAT_START_SCOPE)
                        .map((claim: { key: string }) => [claim.key, claim]),
                ),
            );

        await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId: created.json.threadId }));

        const after = await claims();

        // The deleted chat's ids are gone from its claim; the live chat's claim is untouched.
        expect(after[`${OWNER}:doomed-new`]?.result).not.toContain(created.json.threadId);
        expect(after[`${OWNER}:doomed-new`]?.result).not.toContain(created.json.messageId);
        expect(after[`${OWNER}:doomed-new`]?.threadId ?? null).toBeNull();
        expect(after[`${OWNER}:kept`]?.threadId).toBe(otherThread);

        // A resend of the lost send does not make the chat again: it is told the chat is gone.
        const threadsBefore = await countRows("threads");
        const resent = await send({ clientMessageId: "doomed-new" });

        expect(resent.status).toBe(404);
        expect(await countRows("threads")).toBe(threadsBefore);
        // So is a phone that only asks where the message went. The chat's id is gone from the claim: an empty one stands for it.
        expect(await run(async (ctx) => await savedStartOf(ctx, OWNER, "doomed-new"))).toStrictEqual({ outcome: "gone", threadId: "" });
    });

    it("tells a client that lost the answer of a new chat's send where it went, and that its chat has been locked since", async () => {
        const lookup = async (clientMessageId: string): Promise<any> => await run(async (ctx) => await savedStartOf(ctx, OWNER, clientMessageId));

        state.streamFails = true;
        await expect(send({ clientMessageId: "lost-answer" })).rejects.toThrow("the stream could not be made");

        const found = await lookup("lost-answer");

        expect(found).toMatchObject({ outcome: "ok" });

        await run(async (ctx) => await ctx.db.patch("threads", found.threadId, { lockedAt: Date.now() }));
        expect(await lookup("lost-answer")).toStrictEqual({ outcome: "locked", threadId: found.threadId });
        expect(await lookup("never-sent")).toStrictEqual({ outcome: "none" });
    });

    it("answers 403 when a lock lands after the send's gate and its stream is refused, whatever the error carries", async () => {
        state.lockBeforeStream = threadId;

        const response = await send({ clientMessageId: "late-lock", threadId });

        expect(response.status).toBe(403);
        expect(await countRows("persistentStreams")).toBe(0);
    });

    it("leaves a deleted chat's tombstone alone when a late send gives its claim back, and a resend still creates nothing", async () => {
        const created = await send({ clientMessageId: "tomb" });
        const row = async () =>
            await run(async (ctx) => (await ctx.db.query("idempotencyClaims").collect()).find((claim: { key: string }) => claim.key === `${OWNER}:tomb`));
        const fence = { claimedAt: (await row()).claimedAt, key: `${OWNER}:tomb` };

        await run(async (ctx) => await ctx.runMutation(deleteAllForThreadIdAsync, { threadId: created.json.threadId }));

        // A late send that still holds the fence it was handed gives it back.
        await run(async (ctx) => await ctx.runMutation(releaseChatStart, { claim: fence }));

        expect(await row()).toBeDefined();

        const threadsBefore = await countRows("threads");

        expect((await send({ clientMessageId: "tomb" })).status).toBe(404);
        expect(await countRows("threads")).toBe(threadsBefore);
    });

    it("erases a collaborator's saved claims on the owner's shard when the account is erased, and only theirs", async () => {
        for (const userId of ["collaborator", "other-collaborator"]) {
            await run(
                async (ctx) => await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId }),
            );
        }

        await send({ clientMessageId: "own", threadId });
        state.userId = "collaborator";
        await send({ clientMessageId: "theirs", threadId });
        state.userId = "other-collaborator";
        await send({ clientMessageId: "someone-elses", threadId });
        state.userId = OWNER;

        const keys = async (): Promise<string[]> =>
            await run(async (ctx) =>
                (await ctx.db.query("idempotencyClaims").collect())
                    .filter((claim: { scope: string }) => claim.scope === CHAT_START_SCOPE)
                    .map((claim: { key: string }) => claim.key)
                    .toSorted((left: string, right: string) => left.localeCompare(right, "en")),
            );

        expect(await keys()).toStrictEqual(["collaborator:theirs", "other-collaborator:someone-elses", `${OWNER}:own`]);

        // The routes say which owner shards hold the collaborator's claims: one for each collaborator, none for the owner.
        const routes = await run(async (ctx) => await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page));

        expect(
            routes
                .map((route: { ownerId: string; userId: string }) => `${route.userId}>${route.ownerId}`)
                .toSorted((left: string, right: string) => left.localeCompare(right, "en")),
        ).toStrictEqual([`collaborator>${OWNER}`, `other-collaborator>${OWNER}`]);

        // The erasure's sweep, with each owner shard call answered by the real mutation.
        const swept = await sweepClaimOwners(
            [{ ownerId: "owner-user", senderId: "collaborator" }],
            {
                dropRoute: async ({ ownerId, senderId }) => await run(async (ctx) => await ctx.runMutation(dropStartClaimRoute, { ownerId, userId: senderId })),
                eraseBatch: async ({ senderId }) => await run(async (ctx) => await ctx.runMutation(eraseStartClaimsOfUser, { userId: senderId })),
            },
            { budget: 10 },
        );

        expect(swept.unfinished).toBeNull();
        expect(await keys()).toStrictEqual(["other-collaborator:someone-elses", `${OWNER}:own`]);

        const left = await run(async (ctx) => await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page));

        expect(left.map((route: { userId: string }) => route.userId)).toStrictEqual(["other-collaborator"]);
    });

    it("refuses to save a send of an account that is being erased, so no claim or route is made after the sweep reads them", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "collaborator" }),
        );
        await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: "collaborator" }));
        state.userId = "collaborator";

        await expect(send({ clientMessageId: "racing", threadId })).rejects.toMatchObject({
            code: "CONFLICT",
            message: "This account is erased or being erased, so nothing is saved for it.",
        });

        expect(await countRows("messages")).toBe(0);
        expect(await countRows("startClaimRoutes")).toBe(0);
    });

    it("backfills more legacy claims than one page holds across several runs, each saving its place", async () => {
        for (let index = 0; index < 20; index += 1) {
            await run(
                async (ctx) =>
                    await ctx.db.insert("idempotencyClaims", {
                        claimedAt: 1,
                        expiresAt: Date.now() + CHAT_START_CLAIM_TTL_MS,
                        key: `c-${String(index).padStart(2, "0")}:old`,
                        result: JSON.stringify({ fingerprint: "f", messageId: "m1", threadId }),
                        scope: CHAT_START_SCOPE,
                        userId: `c-${String(index).padStart(2, "0")}`,
                    }),
            );
        }

        const first = await run(async (ctx) => await backfillStartClaimRoutesPage(ctx, "many"));

        expect(first.isDone).toBe(false);

        const second = await run(async (ctx) => await backfillStartClaimRoutesPage(ctx, "many"));

        expect(second.isDone).toBe(true);

        const linked = (await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect())).filter(
            (claim: { scope: string; threadId?: string }) => claim.scope === CHAT_START_SCOPE && claim.threadId === threadId,
        );

        expect(linked).toHaveLength(20);
        expect(await countRows("startClaimRoutes")).toBe(20);
    });

    it("sweeps the claims a merged guest made when the account they merged into is erased", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "guest-a" }),
        );
        state.userId = "guest-a";
        await send({ clientMessageId: "as-a-guest", threadId });
        state.userId = OWNER;

        // The guest merged into an account: the route follows it (`startClaimRoutes.accountId`, re-pointed by the merge's global pass).
        await run(async (ctx) => {
            const [route] = await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page);

            await ctx.db.patch("startClaimRoutes", route._id, { accountId: "account-n" });
        });

        const listed = await run(async (ctx) => await ctx.runQuery(listStartClaimRoutes, { limit: 10, userId: "account-n" }));

        expect(listed).toStrictEqual([{ ownerId: OWNER, senderId: "guest-a" }]);

        await run(async (ctx) => await ctx.runMutation(eraseStartClaimsOfUser, { userId: "guest-a" }));

        const left = await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect());

        expect(left.some((claim: { userId?: string }) => claim.userId === "guest-a")).toBe(false);
    });

    it("backfills the route and chat link of a collaborator's claim saved before routes existed, and none for an owner's", async () => {
        const legacy = (key: string, userId: string) =>
            run(
                async (ctx) =>
                    await ctx.db.insert("idempotencyClaims", {
                        claimedAt: 1,
                        expiresAt: Date.now() + CHAT_START_CLAIM_TTL_MS,
                        key,
                        result: JSON.stringify({ fingerprint: "f", messageId: "m1", threadId }),
                        scope: CHAT_START_SCOPE,
                        userId,
                    }),
            );

        await legacy("collaborator:old", "collaborator");
        await legacy(`${OWNER}:old`, OWNER);
        await run(
            async (ctx) =>
                await ctx.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: Date.now() + 1000,
                    key: "x:unsaved",
                    result: JSON.stringify({ fingerprint: "f" }),
                    scope: CHAT_START_SCOPE,
                    userId: "x",
                }),
        );

        const first = await run(async (ctx) => await backfillStartClaimRoutesPage(ctx, "shard"));

        expect(first.isDone).toBe(true);

        const claims = await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect());
        const withThread = claims.filter((claim: { scope: string; threadId?: string }) => claim.scope === CHAT_START_SCOPE && claim.threadId === threadId);

        expect(withThread.map((claim: { key: string }) => claim.key).toSorted((left: string, right: string) => left.localeCompare(right, "en"))).toStrictEqual([
            "collaborator:old",
            `${OWNER}:old`,
        ]);

        const routes = await run(async (ctx) => await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page));

        expect(routes.map((route: { ownerId: string; userId: string }) => `${route.userId}>${route.ownerId}`)).toStrictEqual([`collaborator>${OWNER}`]);

        // Done once: a second run does nothing, and writes no second route.
        expect((await run(async (ctx) => await backfillStartClaimRoutesPage(ctx, "shard"))).isDone).toBe(true);
        expect(await countRows("startClaimRoutes")).toBe(1);
    });

    it("saves nothing, and records no claim or route, for a sender whose erasure has already finished", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "collaborator" }),
        );
        // The erasure is over: its marker is gone, and so is the account.
        state.erasedUsers.add("collaborator");
        state.userId = "collaborator";

        await expect(send({ clientMessageId: "after-erasure", threadId })).rejects.toMatchObject({
            code: "CONFLICT",
            message: expect.stringContaining("erased"),
        });

        expect(await countRows("messages")).toBe(0);
        expect(await countRows("startClaimRoutes")).toBe(0);
        state.erasedUsers.clear();
    });

    it("a second pass of the sweep removes the claim and route a send recorded after the first pass read the routes", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "collaborator" }),
        );

        const pass = async () => {
            const routes = await run(async (ctx) => await ctx.runQuery(listStartClaimRoutes, { limit: 10, userId: "collaborator" }));

            return await sweepClaimOwners(
                routes,
                {
                    dropRoute: async ({ ownerId, senderId }) =>
                        await run(async (ctx) => await ctx.runMutation(dropStartClaimRoute, { ownerId, userId: senderId })),
                    eraseBatch: async ({ senderId }) => await run(async (ctx) => await ctx.runMutation(eraseStartClaimsOfUser, { userId: senderId })),
                },
                { budget: 10 },
            );
        };
        const claimsOf = async () =>
            await run(
                async (ctx) =>
                    (await ctx.db.query("idempotencyClaims").collect()).filter(
                        (claim: { scope: string; userId?: string }) => claim.scope === CHAT_START_SCOPE && claim.userId === "collaborator",
                    ).length,
            );

        // The first pass reads no route: the send has not saved yet.
        await pass();

        // The send passed its marker check before the erasure began, and saves now.
        state.userId = "collaborator";
        await send({ clientMessageId: "in-flight", threadId });
        state.userId = OWNER;

        expect(await claimsOf()).toBe(1);

        // The second pass, after the grace the workflow waits, finds its route and removes it.
        await pass();

        expect(await claimsOf()).toBe(0);
        expect(await countRows("startClaimRoutes")).toBe(0);
    });

    it("tags a guest's route with the account the guest is merging into, so that account's erasure finds the claim", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "guest-b" }),
        );
        // The merge has marked the guest as merging into an account (`merged-guest`), and the guest's send is still admitted.
        await run(async (ctx) => await ctx.db.insert("shardRoutes", { createdAt: 1, key: "merged-guest:guest-b", ownerId: "account-m" }));
        state.userId = "guest-b";

        await send({ clientMessageId: "guest-send", threadId });

        const routes = await run(async (ctx) => await ctx.db.startClaimRoutes.findMany({}).then((found: { page: any[] }) => found.page));

        expect(routes.map((route: { accountId: string; userId: string }) => [route.accountId, route.userId])).toStrictEqual([["account-m", "guest-b"]]);
    });

    it("saves nothing for a guest merging into an account whose erasure has started, so no claim or route follows it", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: "guest-c" }),
        );
        await run(async (ctx) => await ctx.db.insert("shardRoutes", { createdAt: 1, key: "merged-guest:guest-c", ownerId: "account-e" }));
        await run(async (ctx) => await ctx.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", userId: "account-e" }));
        state.userId = "guest-c";

        await expect(send({ clientMessageId: "late-guest", threadId })).rejects.toMatchObject({
            code: "CONFLICT",
            message: "This account is erased or being erased, so nothing is saved for it.",
        });

        expect(await countRows("messages")).toBe(0);
        expect(await countRows("startClaimRoutes")).toBe(0);
    });

    it("lists the collaborators routed to an erasing owner's shard, and no other, so their claims go before their routes", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("startClaimRoutes", { accountId: "c1", createdAt: 1, ownerId: "erased-owner", userId: "c1" });
            await ctx.db.insert("startClaimRoutes", { accountId: "c2", createdAt: 1, ownerId: "other-owner", userId: "c2" });
        });

        const listed = await run(async (ctx) => await ctx.runQuery(listStartClaimRoutesToOwner, { limit: 10, ownerId: "erased-owner" }));

        expect(listed).toStrictEqual([{ ownerId: "erased-owner", senderId: "c1" }]);
        expect(await countRows("startClaimRoutes")).toBe(2);
    });

    it("tells a trashed chat from a deleted one in the saved-start lookup, which the owner can undo", async () => {
        state.streamFails = true;
        await expect(send({ clientMessageId: "to-trash" })).rejects.toThrow("the stream could not be made");

        const lookup = async (): Promise<any> => await run(async (ctx) => await savedStartOf(ctx, OWNER, "to-trash"));
        const found = await lookup();

        await run(async (ctx) => await ctx.db.patch("threads", found.threadId, { deleted: true, deletedAt: Date.now() }));
        expect((await lookup()).outcome).toBe("trashed");

        await run(async (ctx) => await ctx.db.patch("threads", found.threadId, { deletingAt: Date.now() }));
        expect((await lookup()).outcome).toBe("gone");
    });

    it("records nothing, and extends no claim, for a send that lands after its chat was deleted", async () => {
        const other = await run(async (ctx) => await ctx.db.insert("threads", { model: MODEL, status: "active", title: "Doomed", userId: OWNER }));
        const fingerprint = await chatStartFingerprint({ contentType: "text", prompt: "late", threadId: other });
        const claimed = await run(
            async (ctx) => await ctx.runMutation(claimChatStart, { clientMessageId: "after-delete", fingerprint, streams: true, userId: OWNER }),
        );

        expect(claimed.outcome).toBe("claimed");

        const before = await run(async (ctx) =>
            (await ctx.db.query("idempotencyClaims").collect()).find((claim: { key: string }) => claim.key === `${OWNER}:after-delete`),
        );

        // The chat is deleted for good before the send reaches its save.
        await run(async (ctx) => await ctx.db.patch("threads", other, { deletingAt: Date.now() }));

        await expect(
            run(async (ctx) => await recordStartSaved({ db: ctx.db, now: Date.now() }, claimed.claim, { messageId: "m1", model: MODEL, threadId: other })),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Thread not found" });

        const after = await run(async (ctx) =>
            (await ctx.db.query("idempotencyClaims").collect()).find((claim: { key: string }) => claim.key === `${OWNER}:after-delete`),
        );

        expect(after.expiresAt).toBe(before.expiresAt);
        expect(after.result).not.toContain("m1");
        expect(after.threadId).toBeUndefined();
    });

    it("does not relink a legacy claim of an account that was erased before the backfill reached it, and removes the claim", async () => {
        await run(
            async (ctx) =>
                await ctx.db.insert("idempotencyClaims", {
                    claimedAt: 1,
                    expiresAt: Date.now() + CHAT_START_CLAIM_TTL_MS,
                    key: "erased-one:old",
                    result: JSON.stringify({ fingerprint: "f", messageId: "m1", threadId }),
                    scope: CHAT_START_SCOPE,
                    userId: "erased-one",
                }),
        );
        state.erasedUsers.add("erased-one");

        await run(async (ctx) => await backfillStartClaimRoutesPage(ctx, "shard-erased"));

        expect(await countRows("startClaimRoutes")).toBe(0);

        const left = await run(async (ctx) => await ctx.db.query("idempotencyClaims").collect());

        expect(left.some((claim: { userId?: string }) => claim.userId === "erased-one")).toBe(false);
        state.erasedUsers.clear();
    });

    it("answers a late resend of a saved send with no stream when its stream row is gone, so the client reads the saved reply", async () => {
        const first = await send({ clientMessageId: "purged", threadId });

        await run(async (ctx) => {
            await ctx.db.delete("persistentStreams", first.json.streamId);
        });

        const again = await send({ clientMessageId: "purged", threadId });

        expect(again.json).toMatchObject({ duplicate: true, messageId: first.json.messageId, streamId: null, streaming: false });
        expect(again.json).not.toHaveProperty("streamToken");
    });

    it("stamps a new chat's prompt with the agent that runs it: the model, a custom endpoint's id, or the fallback for a model outside the registry", async () => {
        for (const [model, agentName] of [
            [MODEL, MODEL],
            ["custom:my-endpoint/llama-3", "custom:my-endpoint/llama-3"],
            ["retired/model-that-is-gone", DEFAULT_CHAT_MODEL],
        ] as const) {
            for (const clientMessageId of [undefined, `agent-${String(agentName.length)}-${model.length}`]) {
                const sent = await send({ ...(clientMessageId !== undefined && { clientMessageId }), model });
                const prompt = await run(async (ctx) => await ctx.db.get("messages", sent.json.messageId));

                expect(prompt).toMatchObject({ agentName });
            }
        }
    });

    it("refuses a malformed id and an id on a regenerate", async () => {
        expect((await send({ clientMessageId: "has:colon", threadId })).status).toBe(400);
        expect((await send({ clientMessageId: "x".repeat(129), threadId })).status).toBe(400);
        expect((await send({ clientMessageId: "ok", parentId: "p", regenerate: true, threadId })).status).toBe(400);
        expect(await countRows("messages")).toBe(0);
    });

    it("saves every send without an id, as before", async () => {
        await send({ threadId });
        await send({ threadId });

        expect(state.legacySaves).toBe(2);
        expect(await countRows("messages")).toBe(2);
    });
});

describe("chatStartFingerprint", () => {
    it("digests the same settings alike whatever order their keys were written in, and different values apart", async () => {
        const request = { contentType: "video" as const, prompt: "a shot", threadId: "thread-1" };
        const settings = { cinemaSettings: { camera: "dolly", lens: "35mm" }, model: "m" };
        // The same keys inserted in reverse, outside and inside `cinemaSettings` (a literal would be key-sorted by the formatter).
        const reversed = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).toReversed()) as T;
        const reorderedSettings = reversed({ ...settings, cinemaSettings: reversed(settings.cinemaSettings) });

        expect(Object.keys(reorderedSettings)).toStrictEqual(["model", "cinemaSettings"]);
        expect(Object.keys(reorderedSettings.cinemaSettings)).toStrictEqual(["lens", "camera"]);

        const written = await chatStartFingerprint({ ...request, settings });
        const reordered = await chatStartFingerprint({ ...request, settings: reorderedSettings });
        const changed = await chatStartFingerprint({ ...request, settings: { cinemaSettings: { camera: "dolly", lens: "50mm" }, model: "m" } });

        expect(reordered).toBe(written);
        expect(changed).not.toBe(written);
    });
});
