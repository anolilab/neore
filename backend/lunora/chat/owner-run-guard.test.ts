/**
 * A collaborator (a `write` grantee) never ends or closes what the owner's run is waiting on: the three stops refuse while a
 * run of the owner's would be stopped, and a send by a collaborator leaves the owner's open request alone. The guards sit
 * inside the internal mutations that do the stopping, so each test also names what a refused stop leaves running.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { abortActiveForThread, abortByOrder } from "../agent/streams";
import schema from "../schema";
import { stopGroupTurn } from "./group/functions";
import { ownerRequestOpenFor } from "./functions";
import { OWNER_RUN_CODE } from "./lib/owner-guard-codes";
import { keepOwnerRunCode, OWNER_RUN_MESSAGE } from "./lib/owner-run-guard";
import { createStreamWithMessage } from "./streaming";
import { insertPersistentStream } from "./streaming/persistent/library";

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
const WRITER = "user-writer";
const OTHER_WRITER = "user-other-writer";
const REFUSAL = /owner's reply is running/u;

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => await harness.run(body);
const procedure = (name: string): never => registry.get(`chat_functions:${name}`) as never;
const call = async (userId: string, name: string, args: Record<string, unknown>) =>
    await harness.withIdentity({ userId } as never).mutation(procedure(name), args as never);

const fieldOf = async (
    table: "persistentStreams" | "streamingMessages" | "subAgentRuns" | "threadGoals" | "threads" | "toolApprovalRuns",
    id: string,
    key: string,
) => await run(async (context) => ((await context.db.get(table, id as never)) as Record<string, unknown> | null)?.[key]);

const grant = async (userId: string, permission: "read" | "write" = "write") =>
    await run(
        async (context) =>
            await context.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission,
                revision: 1,
                threadId,
                userId,
            }),
    );

/** A run started as production starts one, then claimed (as a worker would) so a stop has a run to settle. */
const liveStream = async (userId: string, messageId: string, extra: Record<string, unknown> = {}) =>
    await run(async (context) => {
        const streamId = await insertPersistentStream(context, { messageId, streamingConfig: { contentType: "text", model: "m" }, threadId, userId });

        await context.db.patch("persistentStreams", streamId, { expiresAt: Date.now() + 60_000, runClaimedAt: Date.now(), status: "streaming", ...extra });

        return streamId;
    });

/** An app edit generating through the legacy table: `userId` is what the edit's writer stamped (absent on an old row). */
const liveEdit = async (userId: string | undefined, order = 1) =>
    await run(
        async (context) =>
            await context.db.insert("streamingMessages", {
                order,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
                ...(userId !== undefined && { userId }),
            }),
    );

const delegatedRun = async (userId: string) =>
    await run(
        async (context) =>
            await context.db.insert("subAgentRuns", {
                createdAt: Date.now(),
                depth: 1,
                parentThreadId: threadId,
                startedAt: Date.now(),
                status: "running",
                task: "Tidy up the files",
                toolCallId: `call-${userId}`,
                updatedAt: Date.now(),
                userId,
            }),
    );

/** The owner's request waiting on them: a secret card on a reply that is no longer live, as a pause leaves it. */
const ownerSecretRequest = async (replyKey = "reply-A", startedBy = OWNER, extra: Record<string, unknown> = {}) =>
    await run(
        async (context) =>
            await context.db.insert("toolApprovalRuns", {
                approvalId: `appr-${replyKey}`,
                config: {
                    autoMediaEnrichment: false,
                    instructions: "system prompt",
                    mcpServerNames: [],
                    model: "m",
                    replyKey,
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: true,
                    startedBy,
                    toolNames: ["requestSecret"],
                },
                createdAt: Date.now(),
                secretRequest: true,
                status: "pending",
                threadId,
                userId: OWNER,
                ...extra,
            }),
    );

/** A usage-limit wait: the reply stays live with a pause on it (a resume job is queued unless `pauseAwaitsPerson` is set too). */
const PAUSE = {
    from: "owner-prompt",
    id: "pause-1",
    reason: "rate_limit",
    retryAt: Date.now() + 60 * 60 * 1000,
    run: { messageId: "owner-prompt", streamId: "stream-1", streamingConfig: { contentType: "text", model: "m" }, threadId: "thread-1", userId: OWNER },
    status: 429,
} as const;

/** The owner's goal, active between two rounds. */
const activeGoal = async () =>
    await run(
        async (context) =>
            await context.db.insert("threadGoals", {
                config: { model: "m" },
                costMicrodollars: 0,
                createdAt: 1,
                maxCostMicrodollars: 1,
                maxRounds: 5,
                promptMessageId: "prompt",
                round: 1,
                startMessageId: "prompt",
                status: "active",
                text: "Ship it",
                threadId,
                updatedAt: 1,
                userId: OWNER,
                verdicts: [],
            }),
    );

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    threadId = await run(async (context) => await context.db.insert("threads", { model: "m", status: "running", title: "t", userId: OWNER }));
    await grant(WRITER);
    await grant(OTHER_WRITER);
});

afterEach(() => {
    harness.close();
});

describe("a collaborator stopping the owner's reply", () => {
    // The three procedures that end a live run on the `write` level alone, each with the call a client makes.
    const stops: [string, (ownerStream: string) => [string, Record<string, unknown>]][] = [
        ["stopRun", (streamId) => ["stopRun", { streamId, threadId }]],
        ["abortThreadStream", () => ["abortThreadStream", { threadId }]],
        ["abortStreamByMessageId", () => ["abortStreamByMessageId", { messageId: "owner-prompt", threadId }]],
    ];

    it.each(stops)("%s is refused, and the owner's run, the thread and the collaborator's own delegated run stay as they were", async (_name, build) => {
        const ownerStream = await liveStream(OWNER, "owner-prompt");
        const ownersDelegate = await delegatedRun(OWNER);
        const writersDelegate = await delegatedRun(WRITER);
        const [name, args] = build(ownerStream);

        await expect(call(WRITER, name, args)).rejects.toMatchObject({
            code: "CONFLICT",
            data: { code: OWNER_RUN_CODE },
            message: expect.stringMatching(REFUSAL),
        });

        expect(await fieldOf("persistentStreams", ownerStream, "status")).toBe("streaming");
        expect(await fieldOf("persistentStreams", ownerStream, "stoppedAt")).toBeUndefined();
        expect(await fieldOf("threads", threadId, "status")).toBe("running");
        expect(await fieldOf("subAgentRuns", ownersDelegate, "status")).toBe("running");
        expect(await fieldOf("subAgentRuns", writersDelegate, "status")).toBe("running");
    });

    it.each(stops)("%s from the owner still stops the collaborator's run", async (_name, build) => {
        const writerStream = await liveStream(WRITER, "owner-prompt");
        const [name, args] = build(writerStream);

        await call(OWNER, name, args);

        expect(await fieldOf("persistentStreams", writerStream, "status")).toBe("done");
    });

    it("a collaborator stops their own named reply while the owner's runs elsewhere in the thread", async () => {
        const ownerStream = await liveStream(OWNER, "owner-prompt");
        const writerStream = await liveStream(WRITER, "writer-prompt");

        await expect(call(WRITER, "abortStreamByMessageId", { messageId: "writer-prompt", threadId })).resolves.toStrictEqual({ aborted: true });

        expect(await fieldOf("persistentStreams", writerStream, "status")).toBe("done");
        expect(await fieldOf("persistentStreams", ownerStream, "status")).toBe("streaming");
    });

    it("a collaborator's whole-thread stop is refused when any live run is the owner's, and stops none of them", async () => {
        const writerStream = await liveStream(WRITER, "writer-prompt");
        const ownerStream = await liveStream(OWNER, "owner-prompt");

        await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({ code: "CONFLICT" });

        expect(await fieldOf("persistentStreams", writerStream, "status")).toBe("streaming");
        expect(await fieldOf("persistentStreams", ownerStream, "status")).toBe("streaming");
    });

    it("a second collaborator's run is stopped as before: only the owner's runs are protected", async () => {
        const otherStream = await liveStream(OTHER_WRITER, "other-prompt");

        await expect(call(WRITER, "abortThreadStream", { threadId })).resolves.toStrictEqual({ aborted: true });

        expect(await fieldOf("persistentStreams", otherStream, "status")).toBe("done");
    });

    it("a collaborator stops their own reply that continued after the owner answered its request", async () => {
        // The continuation is created under the owner's id whoever's turn it continues; the request it answered names the starter.
        const continuation = await liveStream(OWNER, "writer-prompt");

        await ownerSecretRequest("reply-W", WRITER, { status: "approved", streamId: continuation });

        await expect(call(WRITER, "abortStreamByMessageId", { messageId: "writer-prompt", threadId })).resolves.toStrictEqual({ aborted: true });

        expect(await fieldOf("persistentStreams", continuation, "status")).toBe("done");
    });

    it("a collaborator is still refused for the owner's own continuation", async () => {
        const continuation = await liveStream(OWNER, "owner-prompt");

        await ownerSecretRequest("reply-O", OWNER, { status: "approved", streamId: continuation });

        await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({ data: { code: OWNER_RUN_CODE } });

        expect(await fieldOf("persistentStreams", continuation, "status")).toBe("streaming");
    });

    describe("an app edit generating through the legacy table", () => {
        it("abortThreadStream is refused for the owner's edit, which keeps generating", async () => {
            const edit = await liveEdit(OWNER);

            await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({
                code: "CONFLICT",
                message: expect.stringMatching(REFUSAL),
            });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("abortStreamByMessageId is refused for the owner's edit at the prompt's order, which keeps generating", async () => {
            const prompt = await run(
                async (context) =>
                    await context.db.insert("messages", {
                        message: { content: "edited prompt", role: "user" },
                        order: 1,
                        status: "success",
                        stepOrder: 0,
                        text: "edited prompt",
                        threadId,
                        tool: false,
                        userId: OWNER,
                    }),
            );
            const edit = await liveEdit(OWNER, 1);

            await expect(call(WRITER, "abortStreamByMessageId", { messageId: prompt, threadId })).rejects.toMatchObject({
                code: "CONFLICT",
                message: expect.stringMatching(REFUSAL),
            });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("a row that names no user is the owner's while it is live", async () => {
            const edit = await liveEdit(undefined);

            await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({ code: "CONFLICT" });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("a collaborator's own edit is stopped", async () => {
            const edit = await liveEdit(WRITER);

            await expect(call(WRITER, "abortThreadStream", { threadId })).resolves.toStrictEqual({ aborted: true });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("aborted");
        });

        // Separate transactions: a guard that ran after the persistent stop would leave the collaborator's own reply stopped.
        it("a whole-thread stop with the collaborator's own reply and the owner's edit stops neither", async () => {
            const writerStream = await liveStream(WRITER, "writer-prompt");
            const edit = await liveEdit(OWNER);

            await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({ code: "CONFLICT" });

            expect(await fieldOf("persistentStreams", writerStream, "status")).toBe("streaming");
            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("a stop by message that names the collaborator's own reply leaves the owner's edit at another order alone", async () => {
            const writerStream = await liveStream(WRITER, "writer-prompt");
            const edit = await liveEdit(OWNER, 7);

            await expect(call(WRITER, "abortStreamByMessageId", { messageId: "writer-prompt", threadId })).resolves.toStrictEqual({ aborted: true });

            expect(await fieldOf("persistentStreams", writerStream, "status")).toBe("done");
            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });
    });

    describe("the legacy aborts, called alone", () => {
        // The stop procedures decide in the persistent stop first; the legacy mutations hold the same rule for a call made without it.
        it("abortActiveForThread refuses the owner's edit and aborts nothing", async () => {
            const edit = await liveEdit(OWNER);

            await expect(
                run(async (context) => await context.runMutation(abortActiveForThread, { refuseOwnerRunFor: WRITER, threadId })),
            ).rejects.toMatchObject({
                code: "CONFLICT",
                data: { code: OWNER_RUN_CODE },
            });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("abortByOrder refuses the owner's edit at that order and aborts nothing", async () => {
            const edit = await liveEdit(OWNER, 3);

            await expect(
                run(async (context) => await context.runMutation(abortByOrder, { order: 3, reason: "Aborted by user", refuseOwnerRunFor: WRITER, threadId })),
            ).rejects.toMatchObject({ code: "CONFLICT", data: { code: OWNER_RUN_CODE } });

            expect(await fieldOf("streamingMessages", edit, "stateKind")).toBe("streaming");
        });

        it("both still abort the owner's edit for the owner, and a collaborator's own edit for the collaborator", async () => {
            const ownersEdit = await liveEdit(OWNER, 4);
            const writersEdit = await liveEdit(WRITER, 5);

            await run(async (context) => await context.runMutation(abortByOrder, { order: 5, reason: "Aborted by user", refuseOwnerRunFor: WRITER, threadId }));
            await run(async (context) => await context.runMutation(abortActiveForThread, { refuseOwnerRunFor: OWNER, threadId }));

            expect(await fieldOf("streamingMessages", writersEdit, "stateKind")).toBe("aborted");
            expect(await fieldOf("streamingMessages", ownersEdit, "stateKind")).toBe("aborted");
        });
    });

    describe("the owner's goal", () => {
        it("a collaborator's stop between rounds is refused, not silently ignored, and leaves it running", async () => {
            const goal = await activeGoal();

            await expect(call(WRITER, "abortThreadStream", { threadId })).rejects.toMatchObject({ data: { code: OWNER_RUN_CODE } });

            expect(await fieldOf("threadGoals", goal, "status")).toBe("active");
        });

        it("a collaborator's stop of their own live reply ends only that reply and leaves the owner's goal running", async () => {
            const goal = await activeGoal();
            const own = await liveStream(WRITER, "writer-prompt");

            await call(WRITER, "abortThreadStream", { threadId });

            expect(await fieldOf("persistentStreams", own, "status")).toBe("done");
            expect(await fieldOf("threadGoals", goal, "status")).toBe("active");
        });

        it("the owner's stop still ends it", async () => {
            const goal = await activeGoal();

            await call(OWNER, "abortThreadStream", { threadId });

            expect(await fieldOf("threadGoals", goal, "status")).toBe("stopped");
        });
    });

    describe("with nothing live", () => {
        it("a collaborator's stop leaves the owner's open secret request answerable", async () => {
            const request = await ownerSecretRequest();

            await call(WRITER, "abortThreadStream", { threadId });

            expect(await fieldOf("toolApprovalRuns", request, "status")).toBe("pending");
            expect(await fieldOf("toolApprovalRuns", request, "resolvedBy")).toBeUndefined();
        });

        it("a collaborator's stop still closes a request of their own turn, and leaves the owner's", async () => {
            const owners = await ownerSecretRequest("reply-O");
            const writers = await ownerSecretRequest("reply-W", WRITER);

            await call(WRITER, "abortThreadStream", { threadId });

            expect(await fieldOf("toolApprovalRuns", owners, "status")).toBe("pending");
            expect(await fieldOf("toolApprovalRuns", writers, "status")).toBe("denied");
            expect(await fieldOf("toolApprovalRuns", writers, "resolvedBy")).toBe("abandoned");
        });

        it("the owner's stop still closes it", async () => {
            const request = await ownerSecretRequest();

            await call(OWNER, "abortThreadStream", { threadId });

            expect(await fieldOf("toolApprovalRuns", request, "status")).toBe("denied");
            expect(await fieldOf("toolApprovalRuns", request, "resolvedBy")).toBe("abandoned");
        });
    });
});

describe("a collaborator's send beside the owner's open request", () => {
    const send = async (userId: string) =>
        await run(
            async (context) =>
                await context.runMutation(createStreamWithMessage, {
                    messageId: "m-next",
                    streamingConfig: { contentType: "text", model: "m" },
                    threadId,
                    userId,
                }),
        );

    it("does not close it as abandoned, whoever races it", async () => {
        const request = await ownerSecretRequest();

        await send(WRITER);

        expect(await fieldOf("toolApprovalRuns", request, "status")).toBe("pending");
    });

    it("closes a request of the collaborator's own turn, and still leaves the owner's", async () => {
        const owners = await ownerSecretRequest("reply-O");
        const writers = await ownerSecretRequest("reply-W", WRITER);

        await send(WRITER);

        expect(await fieldOf("toolApprovalRuns", owners, "status")).toBe("pending");
        expect(await fieldOf("toolApprovalRuns", writers, "status")).toBe("denied");
    });

    it("the owner's own message still moves the conversation past it", async () => {
        const request = await ownerSecretRequest();

        await send(OWNER);

        expect(await fieldOf("toolApprovalRuns", request, "status")).toBe("denied");
        expect(await fieldOf("toolApprovalRuns", request, "resolvedBy")).toBe("abandoned");
    });

    it("starts the collaborator's run all the same", async () => {
        const streamId = await send(WRITER);

        expect(await fieldOf("persistentStreams", streamId, "userId")).toBe(WRITER);
    });

    it("leaves the owner's goal running between rounds", async () => {
        const goal = await activeGoal();

        await send(WRITER);

        expect(await fieldOf("threadGoals", goal, "status")).toBe("active");
    });

    it("the owner's own message still ends their goal", async () => {
        const goal = await activeGoal();

        await send(OWNER);

        expect(await fieldOf("threadGoals", goal, "status")).toBe("stopped");
        expect(await fieldOf("threadGoals", goal, "stopReason")).toBe("superseded");
    });
});

describe("the send gate's answer about the owner's open request", () => {
    const isOpen = async (userId: string) => await run(async (context) => await context.runQuery(ownerRequestOpenFor, { threadId: threadId as never, userId }));

    /** The assistant row a paused run saved: a tool call and its request, so the request is on the thread's latest turn. */
    const askOnLatestTurn = async (approvalId: string, order = 1) =>
        await run(
            async (context) =>
                await context.db.insert("messages", {
                    message: {
                        content: [
                            { input: {}, toolCallId: `call-${approvalId}`, toolName: "someTool", type: "tool-call" },
                            { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                        ],
                        role: "assistant",
                    },
                    order,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    userId: OWNER,
                }),
        );

    const pendingApproval = async (approvalId: string, createdAt = Date.now(), startedBy = OWNER) =>
        await run(
            async (context) =>
                await context.db.insert("toolApprovalRuns", {
                    approvalId,
                    config: {
                        autoMediaEnrichment: false,
                        instructions: "system prompt",
                        mcpServerNames: [],
                        model: "m",
                        replyKey: "reply-A",
                        researchDepth: "balanced",
                        searchMode: "chat",
                        shouldAutoContinue: true,
                        startedBy,
                        toolNames: ["someTool"],
                    },
                    createdAt,
                    status: "pending",
                    threadId,
                    userId: OWNER,
                }),
        );

    it("is open for a collaborator while the owner's approval waits on the latest turn", async () => {
        await askOnLatestTurn("appr-1");
        await pendingApproval("appr-1");

        expect(await isOpen(WRITER)).toBe(true);
    });

    it("is never reported to the owner", async () => {
        await askOnLatestTurn("appr-1");
        await pendingApproval("appr-1");

        expect(await isOpen(OWNER)).toBe(false);
    });

    it("is not open without a request, for an expired one, or once the conversation moved past it", async () => {
        expect(await isOpen(WRITER)).not.toBe(true);

        await askOnLatestTurn("appr-old");
        await pendingApproval("appr-old", Date.now() - 30 * 24 * 60 * 60 * 1000);

        expect(await isOpen(WRITER)).not.toBe(true);

        // Fresh and asked on a turn of its own: only the user message after it makes it stale.
        await askOnLatestTurn("appr-stale", 2);
        await pendingApproval("appr-stale");

        expect(await isOpen(WRITER)).toBe(true);

        await run(
            async (context) =>
                await context.db.insert("messages", {
                    message: { content: "moving on", role: "user" },
                    order: 3,
                    status: "success",
                    stepOrder: 0,
                    threadId,
                    userId: OWNER,
                }),
        );

        expect(await isOpen(WRITER)).not.toBe(true);
    });

    it("is not open for a request of a collaborator's own turn", async () => {
        await askOnLatestTurn("appr-w");
        await pendingApproval("appr-w", Date.now(), WRITER);

        expect(await isOpen(OTHER_WRITER)).not.toBe(true);
    });

    it("reads the newest pending requests when more are pending than the gate reads", async () => {
        // Plain approvals the conversation moved past stay pending: the one on the latest turn is the newest.
        for (let index = 0; index < 25; index += 1) {
            await pendingApproval(`appr-stale-${index}`, Date.now() - 60_000 + index);
        }

        await askOnLatestTurn("appr-live");
        await pendingApproval("appr-live");

        expect(await isOpen(WRITER)).toBe(true);
    });

    it("is not open for a collaborator's own continuation waiting on the person", async () => {
        const continuation = await liveStream(OWNER, "writer-prompt", { pause: PAUSE, pauseAwaitsPerson: true });

        await ownerSecretRequest("reply-W", WRITER, { status: "approved", streamId: continuation });

        expect(await isOpen(OTHER_WRITER)).not.toBe(true);
    });

    it("is open while the owner's reply waits out a usage limit for the owner to resume", async () => {
        await liveStream(OWNER, "owner-prompt", { pause: PAUSE, pauseAwaitsPerson: true });

        expect(await isOpen(WRITER)).toBe(true);
    });

    it("is open while the owner's reply waits out a usage limit that resumes by itself", async () => {
        // The default wait: a resume job is queued, no one has to resume it. A newer reply would still supersede it at the reset.
        await liveStream(OWNER, "owner-prompt", { pause: PAUSE });

        expect(await isOpen(WRITER)).toBe(true);
    });

    it("is not open for a collaborator's own paused reply, or a reply that is not paused", async () => {
        await liveStream(WRITER, "writer-prompt", { pause: PAUSE });
        await liveStream(OWNER, "owner-prompt");

        expect(await isOpen(OTHER_WRITER)).toBe(false);
    });
});

describe("a collaborator stopping a group turn", () => {
    const stopTurn = async (userId: string) => await harness.withIdentity({ userId } as never).mutation(stopGroupTurn as never, { threadId } as never);

    beforeEach(async () => {
        await run(
            async (context) =>
                await context.db.patch("threads", threadId, {
                    groupChat: { mode: "supervisor", participants: [{ addedAt: 1, skillId: "skill-a" }] },
                }),
        );
    });

    it("is refused while the turn is the owner's, and the speakers still to come are not cancelled", async () => {
        await liveStream(OWNER, "owner-prompt");

        await expect(stopTurn(WRITER)).rejects.toMatchObject({ code: "CONFLICT", data: { code: OWNER_RUN_CODE }, message: expect.stringMatching(REFUSAL) });

        const groupChat = (await run(async (context) => await context.db.get("threads", threadId as never))) as { groupChat: { stopRequestedAt?: number } };

        expect(groupChat.groupChat.stopRequestedAt).toBeUndefined();
    });

    it("is refused while a speaker of the owner's turn waits on the owner's answer, with no stream live", async () => {
        await run(async (context) => {
            await context.db.insert("messages", {
                message: {
                    content: [
                        { input: {}, toolCallId: "call-gap", toolName: "someTool", type: "tool-call" },
                        { approvalId: "appr-gap", toolCallId: "call-gap", type: "tool-approval-request" },
                    ],
                    role: "assistant",
                },
                order: 1,
                status: "success",
                stepOrder: 0,
                text: "",
                threadId,
                tool: false,
                userId: OWNER,
            });
            await context.db.insert("toolApprovalRuns", {
                approvalId: "appr-gap",
                config: {
                    autoMediaEnrichment: false,
                    instructions: "system prompt",
                    mcpServerNames: [],
                    model: "m",
                    replyKey: "reply-gap",
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: true,
                    startedBy: OWNER,
                    toolNames: ["someTool"],
                },
                createdAt: Date.now(),
                status: "pending",
                threadId,
                userId: OWNER,
            });
        });

        await expect(stopTurn(WRITER)).rejects.toMatchObject({ data: { code: OWNER_RUN_CODE } });
    });

    it("still lets the owner stop their own turn", async () => {
        await liveStream(OWNER, "owner-prompt");
        await stopTurn(OWNER);

        const { groupChat } = (await run(async (context) => await context.db.get("threads", threadId as never))) as { groupChat: { stopRequestedAt?: number } };

        expect(groupChat.stopRequestedAt).toBeTypeOf("number");
    });

    it("still lets a collaborator stop a turn that is theirs", async () => {
        await liveStream(WRITER, "writer-prompt");
        await stopTurn(WRITER);

        const { groupChat } = (await run(async (context) => await context.db.get("threads", threadId as never))) as { groupChat: { stopRequestedAt?: number } };

        expect(groupChat.stopRequestedAt).toBeTypeOf("number");
    });
});

describe("keepOwnerRunCode", () => {
    it("raises the refusal again with its code on data when a nested call dropped data", async () => {
        const dropped = Object.assign(new Error(OWNER_RUN_MESSAGE), { code: "CONFLICT" });

        await expect(
            keepOwnerRunCode(async () => {
                throw dropped;
            }),
        ).rejects.toMatchObject({
            code: "CONFLICT",
            data: { code: OWNER_RUN_CODE },
            message: OWNER_RUN_MESSAGE,
        });
    });

    it("passes every other error through unchanged", async () => {
        const other = Object.assign(new Error("Another reply is running"), { code: "CONFLICT" });

        await expect(
            keepOwnerRunCode(async () => {
                throw other;
            }),
        ).rejects.toBe(other);
    });
});
