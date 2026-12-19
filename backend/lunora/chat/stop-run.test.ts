/**
 * A stop keyed by run id ends that run only: a stuck run stops, a run that has
 * already ended stops nothing (so a late retry never reaches a newer run), and
 * another live run of the thread keeps going.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { saveEditedSiblingHandler } from "../agent/branches";
import { saveMessages } from "../agent/client/messages";
import { addMessagesHandler } from "../agent/messages";
import { addChunk, insertPersistentStream } from "./streaming/persistent/library";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const { sessionFrom } = vi.hoisted(() => {
    return {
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

// A read replica that still holds a grant the primary no longer has: every grant read that does not ask for the primary
// gets `replica.grant` while it is set, the way a lagging replica answers after the owner removed a writer.
const { replica } = vi.hoisted(() => {
    return { replica: {} as { grant?: Record<string, unknown> } };
});

vi.mock("../agent/thread-read-access", async (importOriginal) => {
    const original = await importOriginal<typeof import("../agent/thread-read-access")>();
    const lagging = (context: any): any => {
        const findMany = async (query: { consistency?: string }) =>
            query.consistency !== "primary" && replica.grant !== undefined
                ? { continueCursor: null, isDone: true, page: [replica.grant] }
                : await context.db.threadAccess.findMany(query);
        const db = new Proxy(context.db, {
            get: (target, key) =>
                key === "threadAccess" ? new Proxy(target.threadAccess, { get: (table, name) => (name === "findMany" ? findMany : table[name]) }) : target[key],
        });

        return new Proxy(context, { get: (target, key) => (key === "db" ? db : target[key]) });
    };

    return {
        ...original,
        resolveThreadReadAccess: async (context: any, ...rest: Parameters<typeof original.resolveThreadReadAccess> extends [unknown, ...infer R] ? R : never) =>
            await original.resolveThreadReadAccess(lagging(context), ...rest),
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_streams", await import("../agent/streams"));
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
}, 60_000);

const OWNER = "user-owner";
const STRANGER = "user-stranger";
const CONFLICT = /streaming/u;

let harness: ReturnType<typeof lunoraTest>;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);
const stopRun = (): never => registry.get("chat_functions:stopRun") as never;
const stopAs = async (userId: string, args: { streamId: string; threadId: string }) =>
    await harness.withIdentity({ userId } as never).mutation(stopRun(), args as never);

const fieldOf = async (id: string, key: string): Promise<unknown> => {
    const row = await run(async (context) => (await context.db.get("persistentStreams", id as never)) ?? (await context.db.get("threads", id as never)));

    return (row as Record<string, unknown> | null)?.[key];
};

const runningThread = async (): Promise<string> =>
    await run(async (context) => await context.db.insert("threads", { model: "m", status: "running", title: "t", userId: OWNER }));

/** A run started as production starts one (`insertPersistentStream`, which takes the thread's next run number), then set to `status`. */
const insertStream = async (threadId: string, status: "done" | "error" | "streaming", extra: Record<string, unknown> = {}) =>
    await run(async (context) => {
        const { messageId = "m1", ...rest } = extra as { messageId?: string };
        const streamId = await insertPersistentStream(context, {
            messageId,
            streamingConfig: { contentType: "text", model: "m" },
            threadId,
            userId: OWNER,
        });

        await context.db.patch("persistentStreams", streamId, { expiresAt: Date.now() + 60_000, status, ...rest });

        return streamId;
    });

describe("stopRun", () => {
    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("stops a stuck run whose worker went quiet, and the thread leaves running", async () => {
        const threadId = await runningThread();
        // Claimed by a run that has not written for ten minutes: the case the force-stop is for.
        const streamId = await insertStream(threadId, "streaming", { runClaimedAt: Date.now() - 10 * 60_000 });

        await expect(stopAs(OWNER, { streamId, threadId })).resolves.toStrictEqual({ status: "stopped", stopped: true });
        expect(await fieldOf(streamId, "status")).toBe("done");
        expect(await fieldOf(streamId, "stoppedAt")).toEqual(expect.any(Number));
        expect(await fieldOf(threadId, "status")).toBe("abort");

        // Should the run wake up, its next chunk is refused.
        await expect(run(async (context) => await context.runMutation(addChunk, { final: false, streamId, text: "more" }))).rejects.toThrow(CONFLICT);
    });

    it("stops nothing for a run that already ended, even with a newer run going in the same thread", async () => {
        const threadId = await runningThread();
        const oldRun = await insertStream(threadId, "done");
        const newRun = await insertStream(threadId, "streaming", { messageId: "m2" });

        await expect(stopAs(OWNER, { streamId: oldRun, threadId })).resolves.toStrictEqual({ outcome: "superseded", status: "done", stopped: false });
        expect(await fieldOf(newRun, "status")).toBe("streaming");
        expect(await fieldOf(threadId, "status")).toBe("running");
    });

    // Settling a stop finds the pending row by turn order, which a steered run can share with a run on another message.
    it.each([
        ["the same message", "m1"],
        ["another message", "m2"],
    ])("refuses a run while another reply on %s is live in the thread, and stops neither", async (_label, otherMessageId) => {
        const threadId = await runningThread();
        const named = await insertStream(threadId, "streaming");
        const other = await insertStream(threadId, "streaming", { messageId: otherMessageId });

        await expect(stopAs(OWNER, { streamId: named, threadId })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await fieldOf(named, "status")).toBe("streaming");
        expect(await fieldOf(other, "status")).toBe("streaming");
        expect(await fieldOf(threadId, "status")).toBe("running");
    });

    const groupThread = async (participants: unknown[]): Promise<string> =>
        await run(
            async (context) =>
                await context.db.insert("threads", {
                    groupChat: { mode: "round-robin", participants },
                    model: "m",
                    status: "running",
                    title: "t",
                    userId: OWNER,
                }),
        );

    it("refuses a run in a group chat and stops nothing, since the turn would start its next speaker", async () => {
        const participants = [{ addedAt: 1, skillId: "skill-1" }];
        const threadId = await groupThread(participants);
        const streamId = await insertStream(threadId, "streaming");

        await expect(stopAs(OWNER, { streamId, threadId })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await fieldOf(streamId, "status")).toBe("streaming");
        expect(await fieldOf(threadId, "groupChat")).toStrictEqual({ mode: "round-robin", participants });
    });

    it("stops a run in a chat whose group participants are all gone, which runs as an ordinary chat", async () => {
        const threadId = await groupThread([]);
        const streamId = await insertStream(threadId, "streaming");

        await expect(stopAs(OWNER, { streamId, threadId })).resolves.toStrictEqual({ status: "stopped", stopped: true });
    });

    it("answers a late retry in a group chat with stopped: false, not a conflict", async () => {
        const threadId = await groupThread([{ addedAt: 1, skillId: "skill-1" }]);
        const ended = await insertStream(threadId, "done");

        await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "done", stopped: false });
    });

    it("refuses a run while an app edit is generating in the thread", async () => {
        const threadId = await runningThread();
        const streamId = await insertStream(threadId, "streaming");

        await run(async (context) => {
            await context.db.insert("streamingMessages", {
                order: 1,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
            });
        });

        await expect(stopAs(OWNER, { streamId, threadId })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await fieldOf(streamId, "status")).toBe("streaming");
    });

    it("answers a repeated stop of the thread's latest ended run with its final status, each time", async () => {
        const threadId = await runningThread();
        const ended = await insertStream(threadId, "error");

        for (let attempt = 0; attempt < 2; attempt += 1) {
            await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "error", stopped: false });
        }
    });

    it("still answers superseded once the newer run has been purged", async () => {
        const threadId = await runningThread();
        const oldRun = await insertStream(threadId, "done");
        const newRun = await insertStream(threadId, "done", { messageId: "m2" });

        await run(async (context) => await context.db.delete("persistentStreams", newRun));

        await expect(stopAs(OWNER, { streamId: oldRun, threadId })).resolves.toStrictEqual({ outcome: "superseded", status: "done", stopped: false });
    });

    it("tells two runs started in the same instant apart: the later is finished, the earlier superseded", async () => {
        const threadId = await runningThread();
        const [earlier, later] = await run(async (context) => {
            const first = await insertPersistentStream(context, {
                messageId: "m1",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });
            const second = await insertPersistentStream(context, {
                messageId: "m2",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });

            await context.db.patch("persistentStreams", first, { status: "done" });
            await context.db.patch("persistentStreams", second, { status: "done" });

            return [first, second];
        });

        await expect(stopAs(OWNER, { streamId: later, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "done", stopped: false });
        await expect(stopAs(OWNER, { streamId: earlier, threadId })).resolves.toStrictEqual({ outcome: "superseded", status: "done", stopped: false });
    });

    it("keeps a run the thread's latest when its own tool-approval continuation starts, not superseded by it", async () => {
        const threadId = await runningThread();
        const paused = await insertStream(threadId, "done");

        // What `resumeClaimedRun` does once the person answers: a new stream that continues the reply's first stream (`replyKey`).
        await run(async (context) => {
            await insertPersistentStream(context, {
                continuesStreamId: paused,
                messageId: "approval-1",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });
        });

        await expect(stopAs(OWNER, { streamId: paused, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "done", stopped: false });
    });

    it("takes no new number for a continuation whose reply key names no stream, so an earlier run stays the latest", async () => {
        const threadId = await runningThread();
        const ended = await insertStream(threadId, "done");

        // A headless reply's own key, or a reply whose first stream was purged while its approval waited.
        await run(async (context) => {
            await insertPersistentStream(context, {
                continuesStreamId: "headless:reply",
                messageId: "approval-2",
                streamingConfig: { contentType: "text", model: "m" },
                threadId,
                userId: OWNER,
            });
        });

        await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "done", stopped: false });
    });

    it("answers superseded once an app edit has started a newer reply", async () => {
        const threadId = await runningThread();
        const ended = await insertStream(threadId, "done");

        // An edit saved from the app: its reply streams through another table, with no stream row.
        await run(async (context) => {
            const { messages } = await addMessagesHandler(context, {
                messages: [{ message: { content: [{ text: "question", type: "text" }], role: "user" }, status: "success" }],
                threadId: threadId as never,
                userId: OWNER,
            });

            await saveEditedSiblingHandler(context, {
                message: { content: [{ text: "question, edited", type: "text" }], role: "user" },
                originalMessageId: messages[0]!._id as never,
                userId: OWNER,
            });
        });

        await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "superseded", status: "done", stopped: false });
    });

    it("answers superseded once a media reply has started in the chat", async () => {
        const threadId = await runningThread();
        const ended = await insertStream(threadId, "done");

        // What a media job saves (`savePendingMediaMessage`): a pending reply to the prompt, with no stream row.
        await run(async (context) => {
            const { messages } = await addMessagesHandler(context, {
                messages: [{ message: { content: [{ text: "draw a cat", type: "text" }], role: "user" }, status: "success" }],
                threadId: threadId as never,
                userId: OWNER,
            });

            // Through the client wrapper the media job calls, so a dropped `takesRunSeq` on the way to `addMessages` fails here.
            const runMutation = vi.spyOn(context, "runMutation");

            await saveMessages(context, {
                failPendingSteps: true,
                messages: [{ content: [{ text: "__IMAGE_GENERATING__", type: "text" }], role: "assistant" }],
                metadata: [{ status: "pending" }],
                promptMessageId: messages[0]!._id,
                takesRunSeq: true,
                threadId,
            });

            // One mutation saves the row and moves the counter: split in two, a text run started between them would read replaced.
            expect(runMutation).toHaveBeenCalledOnce();
        });

        await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "superseded", status: "done", stopped: false });
    });

    it("keeps the latest run when a save that would take a run number inserts nothing", async () => {
        const threadId = await runningThread();
        const ended = await insertStream(threadId, "done");

        await run(async (context) => await saveMessages(context, { messages: [], takesRunSeq: true, threadId }));

        await expect(stopAs(OWNER, { streamId: ended, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "done", stopped: false });
    });

    it("reads a failed run as error, though its last chunk closed the stream as done", async () => {
        const threadId = await runningThread();
        const failing = await insertStream(threadId, "streaming");

        await run(async (context) => await context.runMutation(addChunk, { final: true, runEnd: "failed", streamId: failing, text: "" }));

        await expect(stopAs(OWNER, { streamId: failing, threadId })).resolves.toStrictEqual({ outcome: "finished", status: "error", stopped: false });
    });

    it("answers a string that is no stream id as not found", async () => {
        const threadId = await runningThread();

        await expect(stopAs(OWNER, { streamId: "not-a-run", threadId })).resolves.toStrictEqual({ outcome: "not_found", stopped: false });
    });

    it("stops nothing for an id that is not a run of this thread", async () => {
        const threadId = await runningThread();
        const otherThread = await runningThread();
        const elsewhere = await insertStream(otherThread, "streaming");

        await expect(stopAs(OWNER, { streamId: elsewhere, threadId })).resolves.toStrictEqual({ outcome: "not_found", stopped: false });
        expect(await fieldOf(elsewhere, "status")).toBe("streaming");
    });

    it("answers a writer whose grant was revoked as not found, though a replica still holds the grant", async () => {
        const threadId = await runningThread();
        const streamId = await insertStream(threadId, "streaming");
        const grant = await run(async (context) => {
            await context.db.insert("threadAccess", { grantedAt: 0, grantedBy: OWNER, permission: "write", threadId, userId: STRANGER });

            return await context.db.threadAccess.findFirst({ where: { threadId, userId: STRANGER } });
        });

        // The owner removes the grant on the primary; the replica the first read goes to has not seen it yet.
        await run(async (context) => await context.db.delete("threadAccess", grant._id));
        replica.grant = grant;

        try {
            await expect(stopAs(STRANGER, { streamId, threadId })).rejects.toMatchObject({ code: "NOT_FOUND" });
            expect(await fieldOf(streamId, "status")).toBe("streaming");
        } finally {
            delete replica.grant;
        }
    });

    it("answers a caller who cannot write the thread as not found", async () => {
        const threadId = await runningThread();
        const streamId = await insertStream(threadId, "streaming");

        await expect(stopAs(STRANGER, { streamId, threadId })).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await fieldOf(streamId, "status")).toBe("streaming");
    });
});
