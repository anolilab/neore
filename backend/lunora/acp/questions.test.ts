/**
 * A coding agent's form question through the real ingest and the real mutations: the request waits in the stream's pause list, the person's answer
 * is judged against the stored form and queued as a signed `acp_answer`, and the turn's end saves the record on the reply.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Harness } from "../../test/acp-host-fixtures";
import { hostFixtures } from "../../test/acp-host-fixtures";
import { signedIn, signedInNotOwn, signedInWith } from "../../test/signed-in";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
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

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { registerModule } = await import("../../test/registered-api");
const { default: schema } = await import("../schema");
const { applyHostEvents, raiseHostPermissionAlert } = await import("./ingest");
const questions = await import("./questions");
const remote = await import("./remote");
const { hostPermissionPushNames } = await import("../notifications/phone-content");
const { hashPasscode, mintUnlockProof, newPasscodeEpoch } = await import("../lib/thread-lock");
const { reapExpiredHostStreams } = await import("./lib/reap");
const { QUESTION_WAIT_MS } = await import("./lib/question-limits");
const { inputWithoutContext } = await import("../devices/lib/state");

registerModule(registry, "acp_calls", await import("./calls"));
registerModule(registry, "acp_ingest", await import("./ingest"));
registerModule(registry, "agent_sharing", await import("../agent/sharing"));
registerModule(registry, "agent_streams", await import("../agent/streams"));
registerModule(registry, "chat_streaming_persistent_library", await import("../chat/streaming/persistent/library"));
registerModule(registry, "lib_shard_routes", await import("../lib/shard-routes"));
registerModule(registry, "lib_shard_housekeeping", await import("../lib/shard-housekeeping"));

const RE_0 = /no answers/u;
const RE_1 = /not found/iu;
const RE_LOCKED = /locked/u;
const RE_3 = /unknown_field/u;
const RE_4 = /f1: required/u;

const RE_ROW_0 = /f0: wrong_kind/u;
const RE_ROW_1 = /f1: not_a_choice/u;
const RE_ROW_2 = /f1: pick_one/u;
const RE_ROW_3 = /f3: choice_twice/u;
const RE_ROW_4 = /f3: wrong_picks/u;
const RE_ROW_5 = /f4: not_a_whole_number/u;
const RE_ROW_6 = /f4: out_of_range/u;
const RE_ROW_7 = /f5: wrong_format/u;
const RE_ROW_8 = /f0: twice/u;

let harness: Harness;
let ownerId: string;

const { as, insertUser, openSession, pairedDevice, rows, run, sendText, streamOf } = hostFixtures({ harness: () => harness, ownerId: () => ownerId });

const FIELDS = [
    { id: "f0", kind: "text", label: "Branch name", required: true },
    { choices: ["Fast", "Safe"], id: "f1", kind: "choice", label: "Mode", required: true },
    { id: "f2", kind: "boolean", label: "Run the tests", required: false },
    { choices: ["a", "b", "c"], id: "f3", kind: "multi_choice", label: "Targets", max: 2, required: false },
    { id: "f4", kind: "integer", label: "Retries", max: 5, min: 1, required: false },
    { format: "email", id: "f5", kind: "text", label: "Contact", required: false },
];
const ASK = { fields: FIELDS, kind: "question_request", message: "Which branch should I use?", requestId: "q1" };
const GOOD = [
    { id: "f0", value: "feature/x" },
    { id: "f1", value: [1] },
    { id: "f2", value: true },
    { id: "f3", value: [0, 2] },
    { id: "f4", value: 3 },
];

const streamIdOf = async (threadId: string) => {
    const stream = await streamOf(threadId);

    return stream._id;
};
const pendingOf = async (threadId: string) => {
    const stream = await streamOf(threadId);

    return stream.hostPendingPermissions;
};
const QUESTION_SLOT = /^question:(\d+):/u;
const QUESTION_ENTRY = /^question:\d+:q1$/u;
const entryOf = async (threadId: string, requestId = "q1") => {
    const pending: string[] = (await pendingOf(threadId)) ?? [];

    return pending.find((id) => id.endsWith(`:${requestId}`) && id.startsWith("question:")) ?? "";
};
const statusOf = async (threadId: string) => {
    const stream = await streamOf(threadId);

    return stream.status;
};
const firstAnswerCall = async () => {
    const calls = await rows("deviceCalls", { toolName: "acp_answer" });

    return calls[0];
};

const setup = async () => {
    const device = await pairedDevice(ownerId);
    const threadId = await openSession(device);

    await sendText(threadId);

    const post = async (events: unknown[]) => {
        const stream = await streamOf(threadId);
        const chunks = await rows("persistentChunks", { streamId: stream._id });

        return await run(
            async (ctx) =>
                await ctx.runMutation(applyHostEvents, {
                    deviceId: device.deviceId,
                    events,
                    firstSeq: chunks.length,
                    sessionId: "host-s1",
                    threadId,
                    turnId: stream.hostTurnId,
                } as never),
        );
    };
    const answer = async (args: Record<string, unknown>, user = ownerId) =>
        await signedIn(harness, user).mutation(questions.answerHostQuestion as never, { requestId: "q1", threadId, ...args } as never);
    const list = async (args: Record<string, unknown> = {}, user = ownerId) =>
        (await as(user).query(questions.getHostQuestions as never, { threadId, ...args } as never)) as Record<string, any>[];

    return { answer, device, list, post, threadId };
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    ownerId = await insertUser();
});

afterEach(() => {
    harness.close();
});

describe("a form question", () => {
    it("waits in the pause list, is answered once, and the turn's reply keeps the record", async () => {
        const { answer, list, post, threadId } = await setup();

        await post([ASK]);

        expect(await pendingOf(threadId)).toEqual([expect.stringMatching(QUESTION_ENTRY)]);
        expect(await list()).toMatchObject([{ message: "Which branch should I use?", requestId: "q1" }]);

        await expect(answer({ action: "accept", answers: GOOD })).resolves.toEqual({ sent: true });

        const [call] = await rows("deviceCalls", { toolName: "acp_answer" });

        expect(JSON.parse(call?.input as string)).toMatchObject({ action: "accept", answers: GOOD, requestId: "q1" });
        // One open answer per request: a second press finds the first on its way.
        await expect(answer({ action: "accept", answers: GOOD })).resolves.toEqual({ sent: true });
        expect(await rows("deviceCalls", { toolName: "acp_answer" })).toHaveLength(1);

        await post([{ answers: GOOD, kind: "question_resolved", outcome: "answered", requestId: "q1" }]);

        expect(await pendingOf(threadId)).toBeUndefined();
        // Only a waiting question is listed; the answered one is read from the saved reply.
        expect(await list()).toEqual([]);
        await expect(answer({ action: "accept", answers: GOOD })).resolves.toEqual({ reason: "not_waiting", sent: false });

        await post([{ kind: "turn_end", reason: "finished" }]);

        const [reply] = await rows("messages", { "message.role": "assistant", threadId });
        const saved = (reply?.providerMetadata as any).neore.hostQuestions;

        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ requestId: "q1", state: "answered" });
        expect(saved[0].answers).toEqual([
            { note: "feature/x", question: "Branch name", selected: [] },
            { question: "Mode", selected: ["Safe"] },
            { question: "Run the tests", selected: [], value: true },
            { question: "Targets", selected: ["a", "c"] },
            { question: "Retries", selected: [], value: 3 },
        ]);
        expect(saved[0].fields).toBeUndefined();
        expect(await firstAnswerCall()).toMatchObject({ input: "" });
    });

    it("says when the computer stops waiting, from the wait the computer had left when it posted", async () => {
        const { list, post } = await setup();

        await post([ASK, { ...ASK, requestId: "q2", waitLeftMs: 60_000 }]);

        const [whole, late] = await list();
        const chunks = await rows("persistentChunks", {});
        const { _creationTime: asked } = chunks.find((chunk) => (chunk.event as any)?.requestId === "q1") as any;

        expect(whole?.expiresAt).toBe(asked + QUESTION_WAIT_MS);
        expect(whole?.now).toBeGreaterThanOrEqual(asked);
        // Asked beside the first, with a minute left of its half hour.
        expect(late?.expiresAt).toBeLessThan(asked + 120_000);
        await expect(post([{ ...ASK, requestId: "q3", waitLeftMs: QUESTION_WAIT_MS + 1 }])).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.events"),
        });
    });

    it("queues a decline with no answers", async () => {
        const { answer, post } = await setup();

        await post([ASK]);
        await expect(answer({ action: "decline", answers: GOOD })).rejects.toThrow(RE_0);
        await expect(answer({ action: "decline" })).resolves.toEqual({ sent: true });

        const [call] = await rows("deviceCalls", { toolName: "acp_answer" });

        expect(JSON.parse(call?.input as string)).toEqual({ action: "decline", requestId: "q1", sessionId: "host-s1" });
    });

    it.each([
        ["an unknown field", [{ id: "f9", value: "x" }], RE_3],
        ["a missing required field", [{ id: "f0", value: "x" }], RE_4],
        [
            "the wrong kind",
            [
                { id: "f0", value: 3 },
                { id: "f1", value: [0] },
            ],
            RE_ROW_0,
        ],
        [
            "a choice out of range",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [2] },
            ],
            RE_ROW_1,
        ],
        [
            "two picks of a single choice",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0, 1] },
            ],
            RE_ROW_2,
        ],
        [
            "a repeated pick",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0] },
                { id: "f3", value: [1, 1] },
            ],
            RE_ROW_3,
        ],
        [
            "too many picks",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0] },
                { id: "f3", value: [0, 1, 2] },
            ],
            RE_ROW_4,
        ],
        [
            "a fraction for an integer",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0] },
                { id: "f4", value: 2.5 },
            ],
            RE_ROW_5,
        ],
        [
            "a number out of range",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0] },
                { id: "f4", value: 9 },
            ],
            RE_ROW_6,
        ],
        [
            "a bad email",
            [
                { id: "f0", value: "x" },
                { id: "f1", value: [0] },
                { id: "f5", value: "nope" },
            ],
            RE_ROW_7,
        ],
        [
            "an answer twice",
            [
                { id: "f0", value: "x" },
                { id: "f0", value: "y" },
                { id: "f1", value: [0] },
            ],
            RE_ROW_8,
        ],
    ])("refuses %s, naming the field and never the value", async (_name, answers, message) => {
        const { answer, post } = await setup();

        await post([ASK]);
        await expect(answer({ action: "accept", answers })).rejects.toThrow(message);
        expect(await rows("deviceCalls", { toolName: "acp_answer" })).toHaveLength(0);
    });

    it("refuses a text answer that holds a secret and queues nothing", async () => {
        const { answer, post } = await setup();
        const secret = ["sk", "live", "4eC39HqLyjWD".repeat(3)].join("-");

        await post([ASK]);

        await expect(
            answer({
                action: "accept",
                answers: [
                    { id: "f0", value: secret },
                    { id: "f1", value: [0] },
                ],
            }),
        ).resolves.toEqual({ reason: "secret", sent: false });
        expect(await rows("deviceCalls", { toolName: "acp_answer" })).toHaveLength(0);
    });

    it("takes ordinary prose, an address and a path", async () => {
        const { answer, post } = await setup();

        await post([ASK]);
        await expect(
            answer({
                action: "accept",
                answers: [
                    { id: "f0", value: "refactor/the-login-page-and-then-the-settings-page-too" },
                    { id: "f1", value: [0] },
                    { id: "f5", value: "ada@example.com" },
                ],
            }),
        ).resolves.toEqual({ sent: true });
    });

    it.each(["extension", "impersonating"] as const)("takes no answer from a sign-in not the person's own (%s), and a decline", async (kind) => {
        const { post, threadId } = await setup();

        await post([ASK]);

        const caller = await signedInNotOwn(harness, ownerId, kind);
        const answer = async (args: Record<string, unknown>) =>
            await caller.mutation(questions.answerHostQuestion as never, { requestId: "q1", threadId, ...args } as never);

        await expect(answer({ action: "accept", answers: [{ id: "f0", value: "main" }] })).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(firstAnswerCall()).resolves.toBeUndefined();
        await expect(answer({ action: "decline" })).resolves.toMatchObject({ sent: true });
    });

    it("takes an answer from the person's phone", async () => {
        const { post, threadId } = await setup();

        await post([ASK]);

        const phone = await signedInWith(harness, ownerId, { clientGrant: "mobile" });

        await expect(
            phone.mutation(questions.answerHostQuestion as never, { action: "accept", answers: GOOD, requestId: "q1", threadId } as never),
        ).resolves.toEqual({ sent: true });
    });

    it("is the owner's alone", async () => {
        const { answer, list, post } = await setup();
        const other = await insertUser();

        await post([ASK]);
        await expect(answer({ action: "decline" }, other)).rejects.toThrow(RE_1);
        expect(await list({}, other)).toEqual([]);
    });

    /** Locks the chat, and gives the proof an unlock would. */
    const lock = async (threadId: string): Promise<string> => {
        const epoch = newPasscodeEpoch();
        const hashed = await hashPasscode("a passcode", 1000);

        vi.stubEnv("STORAGE_SIGNING_SECRET", "test-signing-secret");
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId as never, { lockedAt: Date.now() });
            await ctx.db.insert("threadPasscodes", {
                createdAt: 1,
                epoch,
                failedAttempts: 0,
                hash: hashed.hash,
                iterations: hashed.iterations,
                salt: hashed.salt,
                threadId: threadId as never,
                updatedAt: 1,
                userId: ownerId,
            });
        });

        const { proof } = await mintUnlockProof({ epoch, threadId, userId: ownerId }, "test-signing-secret", Date.now());

        return proof;
    };

    it("shows nothing for a locked chat without its proof", async () => {
        const { list, post, threadId } = await setup();

        await post([ASK]);

        const unlockProof = await lock(threadId);

        expect(await list()).toEqual([]);
        expect(await list({ unlockProof })).toHaveLength(1);
    });

    it("takes neither an answer nor a decline in a locked chat without its proof", async () => {
        const { answer, post, threadId } = await setup();

        await post([ASK]);

        const unlockProof = await lock(threadId);

        await expect(answer({ action: "accept", answers: GOOD })).rejects.toThrow(RE_LOCKED);
        await expect(answer({ action: "decline" })).rejects.toThrow(RE_LOCKED);
        await expect(answer({ action: "decline", unlockProof: "made-up" })).rejects.toThrow(RE_LOCKED);
        expect(await rows("deviceCalls", { toolName: "acp_answer" })).toHaveLength(0);

        await expect(answer({ action: "accept", answers: GOOD, unlockProof })).resolves.toEqual({ sent: true });
    });

    it("says sent again only for the answer that is on its way, not for another one", async () => {
        const { answer, post } = await setup();

        await post([ASK]);
        await expect(answer({ action: "accept", answers: GOOD })).resolves.toEqual({ sent: true });
        await expect(answer({ action: "accept", answers: GOOD })).resolves.toEqual({ sent: true });

        const other = [{ id: "f0", value: "feature/y" }, ...GOOD.slice(1)];

        await expect(answer({ action: "accept", answers: other })).resolves.toEqual({ reason: "not_waiting", sent: false });
        await expect(answer({ action: "decline" })).resolves.toEqual({ reason: "not_waiting", sent: false });
        expect(await rows("deviceCalls", { toolName: "acp_answer" })).toHaveLength(1);
    });

    it("shows nothing of a queued answer in the computer's list of calls, which asks for no proof", async () => {
        const { answer, post } = await setup();

        await post([ASK]);
        await answer({ action: "accept", answers: GOOD });

        const [call] = await rows("deviceCalls", { toolName: "acp_answer" });

        expect(call?.input).toContain("feature/x");
        expect(inputWithoutContext(call as never)).toBe("");
    });

    it("refuses a question with an empty id, which nothing could answer", async () => {
        const { post } = await setup();

        await expect(post([{ ...ASK, requestId: "" }])).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.events") });
    });

    it("keeps a declined, an expired and a refused form in the saved reply only", async () => {
        const { list, post, threadId } = await setup();

        await post([
            ASK,
            { kind: "question_resolved", outcome: "declined", requestId: "q1" },
            { ...ASK, requestId: "q2" },
            { kind: "question_resolved", outcome: "expired", requestId: "q2" },
            { kind: "question_refused", labels: ["API key"], message: "Which key?", reason: "secret" },
        ]);

        expect(await list()).toEqual([]);

        await post([{ kind: "turn_end", reason: "finished" }]);

        const [reply] = await rows("messages", { "message.role": "assistant", threadId });

        expect((reply?.providerMetadata as any).neore.hostQuestions).toMatchObject([
            { state: "declined" },
            { state: "expired" },
            { labels: ["API key"], reason: "secret", state: "refused" },
        ]);
    });

    it("refuses a form whose fields are malformed", async () => {
        const { post } = await setup();

        await expect(post([{ ...ASK, fields: [FIELDS[0], { ...FIELDS[0] }] }])).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.events"),
        });
        await expect(post([{ ...ASK, fields: [{ choices: ["x"], id: "f0", kind: "text", label: "A", required: true }] }])).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.events"),
        });
        await expect(post([{ ...ASK, fields: [] }])).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.events") });
    });

    it("withdraws an answer still on its way when the turn ends, and a pause the reaper leaves alone", async () => {
        const { answer, post, threadId } = await setup();

        await post([ASK]);
        await run(async (ctx) => await reapExpiredHostStreams(ctx as never, Date.now() + 10 * 60_000));
        expect(await statusOf(threadId)).not.toBe("timeout");

        await answer({ action: "decline" });
        await post([{ kind: "turn_end", reason: "finished" }]);

        const [call] = await rows("deviceCalls", { toolName: "acp_answer" });

        expect(call).toMatchObject({ error: "The turn ended", input: "", status: "expired" });

        const [reply] = await rows("messages", { "message.role": "assistant", threadId });

        // The turn only asked a question: it is saved all the same. The computer never said how it ended, and the record does not claim it did.
        expect((reply?.providerMetadata as any).neore.hostQuestions).toMatchObject([{ requestId: "q1", state: "unrecorded" }]);
    });
});

describe("the inbox row of a pause", () => {
    const alertFor = async (threadId: string, pauseEntry: string) => {
        const stream = await streamOf(threadId);
        const pauseSeq = Number(QUESTION_SLOT.exec(pauseEntry)?.[1] ?? 1);

        await run(async (ctx) => await ctx.runMutation(raiseHostPermissionAlert, { pauseSeq, requestId: pauseEntry, streamId: stream._id } as never));

        return await rows("notifications", { userId: ownerId });
    };
    const PERMISSION = { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId: "p1", tool: "Bash" };

    it("is an ask_user row for a pause a question opened, and a tool_approval one for a permission", async () => {
        const first = await setup();

        await first.post([ASK]);
        expect(await alertFor(first.threadId, await entryOf(first.threadId))).toMatchObject([{ type: "ask_user" }]);
        expect(JSON.stringify(await rows("notifications", { userId: ownerId }))).not.toContain("Which branch");
    });

    it("is made for the request that opened the pause: a permission first, then a question", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION, ASK]);
        expect(await pendingOf(threadId)).toEqual(["p1", expect.stringMatching(QUESTION_ENTRY)]);
        expect(await alertFor(threadId, "p1")).toMatchObject([{ type: "tool_approval" }]);

        const streamId = await streamIdOf(threadId);
        const names = await run(async (ctx) => await hostPermissionPushNames(ctx, { streamId, threadId, userId: ownerId }));

        // The phone's Approve and Deny are for the permission alone.
        expect(names).toMatchObject({ canApprove: true, requestId: "p1" });
    });

    it("is an ask_user row when a question came first, and the phone names no permission for a pause of a question alone", async () => {
        const { post, threadId } = await setup();

        await post([ASK, PERMISSION]);
        expect(await alertFor(threadId, await entryOf(threadId))).toMatchObject([{ type: "ask_user" }]);

        const only = await setup();

        await only.post([ASK]);

        const onlyStreamId = await streamIdOf(only.threadId);
        const names = await run(async (ctx) => await hostPermissionPushNames(ctx, { streamId: onlyStreamId, threadId: only.threadId, userId: ownerId }));

        expect(names).toEqual({ generic: true });
    });
});

describe("the inbox row after the opening request was answered", () => {
    const PERMISSION = (requestId: string) => {
        return { kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId, tool: "Bash" };
    };
    const resolvedPermission = (requestId: string) => {
        return { kind: "permission_resolved", outcome: "allowed", requestId };
    };
    const alert = async (threadId: string, pauseSeq: number, requestId = "gone") => {
        const stream = await streamOf(threadId);

        await run(async (ctx) => await ctx.runMutation(raiseHostPermissionAlert, { pauseSeq, requestId, streamId: stream._id } as never));

        return await rows("notifications", { userId: ownerId });
    };

    it("is still raised, as ask_user, for the question left when the permission that opened the pause was answered", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1"), ASK]);
        await post([resolvedPermission("p1")]);

        expect(await alert(threadId, 0)).toMatchObject([{ type: "ask_user" }]);
    });

    it("is still raised, as tool_approval, for the permission left when the question that opened the pause was answered", async () => {
        const { post, threadId } = await setup();

        await post([ASK, PERMISSION("p1")]);
        await post([{ kind: "question_resolved", outcome: "declined", requestId: "q1" }]);

        expect(await alert(threadId, 0)).toMatchObject([{ type: "tool_approval" }]);
    });

    it("is still raised for the second permission of one pause", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1"), PERMISSION("p2")]);
        await post([resolvedPermission("p1")]);

        expect(await alert(threadId, 0)).toMatchObject([{ type: "tool_approval" }]);
    });

    it("writes nothing when the pause closed and another one opened since", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1")]);
        await post([resolvedPermission("p1"), PERMISSION("p2")]);

        expect(await alert(threadId, 0)).toEqual([]);
    });

    // More chunks than the job reads at a time (400) between the opening of the pause and now.
    const CHATTER = Array.from({ length: 420 }, () => {
        return { kind: "text", text: "." };
    });

    it("writes nothing when the pause's end lies past the first chunks the job reads", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1"), ...CHATTER, resolvedPermission("p1"), PERMISSION("p2")]);

        expect(await alert(threadId, 0, "p1")).toEqual([]);
    });

    it("is raised in a long pause whose opening request was answered while another waits", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1"), PERMISSION("p2"), ...CHATTER, resolvedPermission("p1")]);

        expect(await alert(threadId, 0, "p1")).toMatchObject([{ type: "tool_approval" }]);
    });

    it("is raised in a long pause whose opening request still waits", async () => {
        const { post, threadId } = await setup();

        await post([PERMISSION("p1"), ...CHATTER]);

        expect(await alert(threadId, 0, "p1")).toMatchObject([{ type: "tool_approval" }]);
    });
});

describe("the live read of waiting questions", () => {
    it("lists a question past the saved reply's cap and takes its answer", async () => {
        const { answer, list, post } = await setup();

        await post(
            Array.from({ length: 22 }, (_unused, index) => {
                return { ...ASK, requestId: `q${String(index + 1)}` };
            }),
        );

        expect(await list()).toHaveLength(22);
        await expect(answer({ action: "decline", requestId: "q22" })).resolves.toEqual({ sent: true });
    });

    it("ignores a pause entry of another shape and one whose chunk is not that request", async () => {
        const { list, post, threadId } = await setup();

        await post([ASK]);

        const stream = await streamOf(threadId);
        const [real] = stream.hostPendingPermissions ?? [];

        await run(async (ctx) => {
            await ctx.db.patch("persistentStreams", stream._id, {
                hostPendingPermissions: [
                    "question:q1",
                    "question:x:q1",
                    "question:",
                    "question:99999:q1",
                    real?.replace(":q1", ":other") ?? "",
                    "p9",
                    real ?? "",
                ],
            } as never);
        });

        expect(await list()).toMatchObject([{ requestId: "q1" }]);
    });

    it("reads no chunk while only a permission waits", async () => {
        const { list, post } = await setup();

        await post([{ kind: "permission_request", options: [], requestId: "p1", tool: "Bash" }]);
        expect(await list()).toEqual([]);
    });
});

describe("the pending permissions read", () => {
    it("never lists a question as a permission", async () => {
        const { post, threadId } = await setup();

        await post([ASK]);
        await expect(as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never)).resolves.toEqual([]);
    });

    it("lists and answers a permission whose own id reads like a question's entry", async () => {
        const { post, threadId } = await setup();
        const list = async () => await as(ownerId).query(remote.getHostPendingPermissions as never, { threadId } as never);

        for (const requestId of ["question:0:q1", "permission:x"]) {
            await post([{ kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "o1" }], requestId, tool: "Bash" }]);
            await expect(list()).resolves.toMatchObject([{ requestId }]);
            await expect(
                signedIn(harness, ownerId).mutation(remote.answerHostPermission as never, { optionId: "o1", requestId, threadId } as never),
            ).resolves.toEqual({
                sent: true,
            });
            await post([{ kind: "permission_resolved", outcome: "allowed", requestId }]);
            await expect(list()).resolves.toEqual([]);
        }
    });
});
