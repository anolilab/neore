/**
 * The woken turn of a background command (`shell_run` with `wake`): which runs and computers may arrange one, how many,
 * the computer's signed report of the end, what keeps the turn from running, the round it is charged, and what stops the
 * command with its chat.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";
import { signedIn } from "../../test/signed-in";

const { enqueued, headless, registry, sessionFrom } = vi.hoisted(() => {
    return {
        enqueued: [] as Record<string, unknown>[],
        headless: vi.fn(),
        registry: new Map<string, unknown>(),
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

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJobAfterCommit: async (_ctx: unknown, _ref: unknown, args: Record<string, unknown>) => {
            enqueued.push(args);
        },
    };
});

vi.mock("../chat/lib/headless-run", () => {
    return { runHeadlessAgent: headless };
});

// `lib/encryption.ts` refuses to load without a key.
const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const { default: schema } = await import("../schema");
const functions = await import("./functions");
const internals = await import("./internal");
const wake = await import("./wake");
const { signDevicePayload } = await import("./lib/signing");
const { wakeReportDeadlineMs } = await import("./lib/jobs");
const { computeTaint } = await import("./lib/taint");
const { appWrittenPrompt, carriesOthersAppText } = await import("../chat/lib/attached-text");
const { softDeleteThread } = await import("../agent/threads");
const { addMessagesHandler } = await import("../agent/messages");
const { docsToModelMessages } = await import("../agent/mapping");
const { toUIMessages } = await import("../agent/ui-messages");
const { foldedTaint } = await import("../agent/thread-summaries");
const { redactUIMessagesForPublicViewer, toPublicThreadMessages } = await import("../chat/lib/public-thread");
const { buildSnapshotMessages } = await import("../chat/lib/snapshot");
const { stopActiveForThread } = await import("../chat/streaming/persistent/library");

registerModule(registry, "devices_wake", wake);
registerModule(registry, "source_control_pr_watch_wake", await import("../source-control/pr-watch-wake"));

const SIGNATURE_ERROR = /signature/u;
const BEING_WOKEN_ERROR = /being woken/u;

let harness: ReturnType<typeof lunoraTest>;
let ownerId: string;
let threadId: string;
let device: { deviceId: string; secret: string };

const run = async <T>(step: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(step)) as T;

const shellRun = (properties: Record<string, unknown>) => [
    {
        description: "Run a command",
        inputSchema: { properties: { command: { type: "string" }, ...properties }, type: "object" },
        kind: "shell",
        name: "shell_run",
        readOnly: false,
    },
    {
        description: "Stop one",
        inputSchema: { properties: { jobId: { type: "string" } }, type: "object" },
        kind: "shell",
        name: "shell_job_stop",
        readOnly: false,
    },
];

const pairedDevice = async (tools = shellRun({ wake: { type: "boolean" } })) => {
    const paired = (await signedIn(harness, ownerId).mutation(functions.registerDevice as never, { name: "Laptop", platform: "linux" } as never)) as {
        deviceId: string;
        secret: string;
    };
    const payload = JSON.stringify({ deviceId: paired.deviceId, issuedAt: Date.now(), kind: "manifest", tools, v: 1 });

    await signedIn(harness, ownerId).mutation(
        functions.updateDeviceManifest as never,
        { deviceId: paired.deviceId, payload, signature: await signDevicePayload(paired.secret, "manifest", payload) } as never,
    );

    return paired;
};

/** A call of the person's own run, unless `impersonated` says otherwise (`unsaid`: the run does not say). */
const createCall = async (input: Record<string, unknown>, options: { deviceId?: string; impersonated?: boolean | "unsaid"; toolCallId?: string } = {}) => {
    const { impersonated = false, toolCallId } = options;

    return await run<{ callId?: string; error?: string }>(
        async (ctx) =>
            await ctx.runMutation(internals.createDeviceCall, {
                deviceId: options.deviceId ?? device.deviceId,
                ...(impersonated !== "unsaid" && { impersonated }),
                ...(toolCallId !== undefined && { toolCallId }),
                input: JSON.stringify(input),
                taintedBy: [],
                threadId,
                toolName: "shell_run",
                userId: ownerId,
            }),
    );
};

const readCall = async (callId: string) => await run<Record<string, any>>(async (ctx) => await ctx.db.get("deviceCalls", callId));

/** The computer takes the call and answers that its command still runs as `jobId`, or how it ended. */
const answer = async (callId: string, fields: Record<string, unknown>) => {
    const claim = { callId, claimId: "window-a", deviceId: device.deviceId };

    await signedIn(harness, ownerId).mutation(functions.claimDeviceCall as never, claim as never);

    const payload = JSON.stringify({ callId, deviceId: device.deviceId, kind: "result", output: "", status: "completed", v: 1, ...fields });

    await signedIn(harness, ownerId).mutation(
        functions.completeDeviceCall as never,
        { ...claim, payload, signature: await signDevicePayload(device.secret, "result", payload) } as never,
    );
};

const waking = async (jobId = "job-1a-1", toolCallId?: string) => {
    const { callId } = await createCall({ command: "make test", wake: true }, { toolCallId });

    await answer(callId!, { job: { id: jobId, running: true } });

    return callId!;
};

const report = async (callId: string, fields: Record<string, unknown> = {}, secret = device.secret) => {
    const payload = JSON.stringify({
        callId,
        deviceId: device.deviceId,
        exitCode: 0,
        issuedAt: Date.now(),
        jobId: "job-1a-1",
        kind: "job_end",
        output: "all tests passed\n",
        threadId,
        truncated: false,
        v: 1,
        ...fields,
    });

    return (await signedIn(harness, ownerId).mutation(
        functions.reportDeviceJobEnd as never,
        { deviceId: device.deviceId, payload, signature: await signDevicePayload(secret, "job_end", payload) } as never,
    )) as { settled: boolean };
};

const replyRunning = async () => await run(async (ctx) => await ctx.db.insert("persistentStreams", { status: "streaming", threadId, userId: ownerId }));

/** A run paused on the owner's yes: its call and request on the latest turn, and the pending row beside them. */
const approvalWaiting = async () =>
    await run(async (ctx) => {
        await ctx.db.insert("messages", {
            message: {
                content: [
                    { input: {}, toolCallId: "call-a", toolName: "someTool", type: "tool-call" },
                    { approvalId: "appr-1", toolCallId: "call-a", type: "tool-approval-request" },
                ],
                role: "assistant",
            },
            order: 1,
            status: "success",
            stepOrder: 0,
            threadId,
            userId: ownerId,
        });
        await ctx.db.insert("toolApprovalRuns", {
            approvalId: "appr-1",
            config: {
                autoMediaEnrichment: false,
                instructions: "",
                mcpServerNames: [],
                model: "m",
                replyKey: "reply-A",
                researchDepth: "balanced",
                searchMode: "chat",
                shouldAutoContinue: true,
                startedBy: ownerId,
                toolNames: ["someTool"],
            },
            createdAt: Date.now(),
            status: "pending",
            threadId,
            userId: ownerId,
        });
    });

/** An edit's reply streams in `streamingMessages`, not as a persistent stream. */
const editRunning = async () =>
    await run(
        async (ctx) =>
            await ctx.db.insert("streamingMessages", {
                order: 0,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId,
                userId: ownerId,
            }),
    );

const insertRow = async (row: { content?: string; order: number; parentMessageId?: string; role?: string; status?: string; stepOrder?: number }) =>
    await run<string>(
        async (ctx) =>
            await ctx.db.insert("messages", {
                message: { content: row.content ?? "", role: row.role ?? "assistant" },
                order: row.order,
                ...(row.parentMessageId !== undefined && { parentMessageId: row.parentMessageId }),
                status: row.status ?? "success",
                stepOrder: row.stepOrder ?? 0,
                threadId,
                userId: ownerId,
            }),
    );

const goalAtWork = async () =>
    await run(
        async (ctx) =>
            await ctx.db.insert("threadGoals", {
                config: { model: "m" },
                costMicrodollars: 0,
                createdAt: 1,
                maxCostMicrodollars: 1,
                maxRounds: 5,
                promptMessageId: "p",
                round: 1,
                startMessageId: "p",
                status: "active",
                text: "Ship it",
                threadId,
                updatedAt: 1,
                userId: ownerId,
                verdicts: [],
            }),
    );

const notices = async () =>
    await run<{ type: string }[]>(async (ctx) => {
        const { page } = await ctx.db.notifications.findMany({ where: { userId: ownerId } });

        return page;
    });

beforeEach(async () => {
    enqueued.length = 0;
    headless.mockReset();
    harness = lunoraTest(schema);
    await warmGlobalDb(harness);
    ownerId = await run(async (ctx) => await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "O", updatedAt: 0 }));
    threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "active", title: "Build", userId: ownerId }));
    device = await pairedDevice();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("who may arrange a woken turn", () => {
    it("signs a wake only for a run known to be the person's own, on a computer that can report the end", async () => {
        const own = await createCall({ command: "make", wake: true });
        const row = await readCall(own.callId!);

        expect(row.jobWake).toBe(true);
        expect(JSON.parse(row.envelope)).toMatchObject({ shellJobs: true, shellWake: true });

        for (const impersonated of [true, "unsaid"] as const) {
            const other = await createCall({ command: "make", wake: true }, { impersonated });
            const unsigned = await readCall(other.callId!);

            expect(unsigned.jobWake).toBeUndefined();
            expect(JSON.parse(unsigned.envelope)).not.toHaveProperty("shellWake");
            await answer(other.callId!, {});
        }

        const older = await pairedDevice(shellRun({ background: { type: "boolean" } }));
        const call = await createCall({ command: "make", wake: true }, { deviceId: older.deviceId });
        const onOlder = await readCall(call.callId!);

        expect(onOlder.jobWake).toBeUndefined();
    });

    it("takes two waking commands of a chat, and the third only once one of them is over", async () => {
        const first = await waking("job-1a-1");

        await waking("job-1a-2");

        await expect(createCall({ command: "make", wake: true })).resolves.toStrictEqual({ error: "wake_limit" });
        await expect(createCall({ command: "ls" })).resolves.toHaveProperty("callId");

        await report(first);

        await expect(createCall({ command: "make", wake: true })).resolves.toHaveProperty("callId");
    });

    it("promises none in a chat where no turn could run", async () => {
        for (const fields of [{ lockedAt: 1 }, { statelessMode: true }]) {
            await run(async (ctx) => await ctx.db.patch("threads", threadId, fields));

            const { callId } = await createCall({ command: "make", wake: true });
            const row = await readCall(callId!);

            expect(row.jobWake).toBeUndefined();
            await answer(callId!, {});
            await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: null, statelessMode: false }));
        }
    });

    it("promises none while a goal is at work", async () => {
        await goalAtWork();

        const { callId } = await createCall({ command: "make", wake: true });
        const row = await readCall(callId!);

        expect(row.jobWake).toBeUndefined();
        expect(JSON.parse(row.envelope)).not.toHaveProperty("shellWake");
    });

    it("queues, as it signs one, the notice for a report that never comes", async () => {
        const callId = await waking();
        const queued = harness.scheduler.list().filter((job) => (job.args as { callId?: string }).callId === callId);

        // The limit of 30 minutes, the hour the computer keeps its report, and a little more.
        expect(queued.map((job) => job.scheduledFor - job.enqueuedAt)).toStrictEqual([95 * 60_000]);

        await run(async (ctx) => await ctx.runMutation(wake.expireCommandWake, { callId }));

        const row = await readCall(callId);

        expect(row).toMatchObject({ jobExpiresAt: 0, jobWake: false });
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
        await expect(notices()).resolves.toHaveLength(1);
    });

    it.each([
        ["was delivered", async (callId: string) => await report(callId)],
        [
            "was stopped by the person",
            async () => await signedIn(harness, ownerId).mutation(functions.stopDeviceJob as never, { toolCallId: "tool-1" } as never),
        ],
        [
            "ran on a computer removed since",
            async () => await signedIn(harness, ownerId).mutation(functions.revokeDevice as never, { deviceId: device.deviceId } as never),
        ],
    ])("writes no notice for a wake that %s", async (_what, end) => {
        const callId = await waking("job-1a-1", "tool-1");

        await end(callId);
        await run(async (ctx) => await ctx.runMutation(wake.expireCommandWake, { callId }));

        await expect(notices()).resolves.toStrictEqual([]);
    });

    it("owes no wake for a command that ended within its own call", async () => {
        const { callId } = await createCall({ command: "true", wake: true });

        await answer(callId!, { exitCode: 0 });

        const row = await readCall(callId!);

        expect(row.jobWake).toBe(false);
    });

    it("keeps a waking command going until its report can no longer come", async () => {
        const { callId } = await createCall({ command: "make", wake: true, wakeMinutes: 100 });

        await answer(callId!, { job: { id: "job-1a-1", running: true } });

        const keep = async () =>
            (await signedIn(harness, ownerId).mutation(
                functions.checkDeviceServers as never,
                { deviceId: device.deviceId, servers: [{ id: "job-1a-1", threadId }] } as never,
            )) as { kept: string[] };

        const start = Date.now();
        const deadline = wakeReportDeadlineMs(JSON.stringify({ command: "make", wake: true, wakeMinutes: 100 }));

        vi.useFakeTimers({ now: start + 99 * 60_000, toFake: ["Date"] });
        await expect(keep()).resolves.toStrictEqual({ kept: ["job-1a-1"] });
        vi.setSystemTime(start + deadline + 60_000);
        await expect(keep()).resolves.toStrictEqual({ kept: [] });
    });

    it("keeps a waking command after the computer slept through part of its limit", async () => {
        // The computer's own timers stop in its sleep, so its 30 minutes are not over though the wall clock says so.
        const { callId } = await createCall({ command: "make", wake: true });

        await answer(callId!, { job: { id: "job-1a-2", running: true } });

        vi.useFakeTimers({ now: Date.now() + 45 * 60_000, toFake: ["Date"] });
        await expect(
            signedIn(harness, ownerId).mutation(
                functions.checkDeviceServers as never,
                { deviceId: device.deviceId, servers: [{ id: "job-1a-2", threadId }] } as never,
            ),
        ).resolves.toStrictEqual({ kept: ["job-1a-2"] });
    });
});

describe("the computer's report of a command's end", () => {
    it("claims and charges one woken turn, once", async () => {
        const callId = await waking();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { inputNeededUntil: Date.now() + 60_000 }));

        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        await expect(report(callId)).resolves.toStrictEqual({ settled: true });

        const row = await readCall(callId);

        expect(enqueued).toHaveLength(1);
        // What the command printed is kept on the call, never in the job's arguments.
        expect(enqueued[0]).toMatchObject({ callId, threadId, userId: ownerId });
        expect(JSON.stringify(enqueued[0])).not.toContain("all tests passed");
        expect(row.wakeEnd).toMatchObject({ exitCode: 0, output: "all tests passed\n" });
        const thread = await run<Record<string, unknown>>(async (ctx) => await ctx.db.get("threads", threadId));

        expect(thread.inputNeededUntil ?? undefined).toBeUndefined();
        expect(row).toMatchObject({ jobExpiresAt: 0, jobWake: false });
        expect(row.wakeLeaseUntil).toBeGreaterThan(Date.now());
        expect(row.wakeRefund.keys.length).toBeGreaterThan(0);
    });

    it("cuts the output to its last 8 KiB whatever the computer sends", async () => {
        const callId = await waking();

        await report(callId, { output: `${"x".repeat(20_000)}END` });

        const row = await readCall(callId);
        const { output } = row.wakeEnd;

        expect(output).toHaveLength(8 * 1024);
        expect(output.endsWith("END")).toBe(true);
    });

    it("refuses a report another secret signed", async () => {
        const callId = await waking();

        await expect(report(callId, {}, "0".repeat(64))).rejects.toThrow(SIGNATURE_ERROR);
        expect(enqueued).toHaveLength(0);
    });

    it("tells the person when the chat is still busy as the computer is about to give up", async () => {
        const callId = await waking();

        await replyRunning();

        await expect(report(callId, { endedSecondsAgo: 56 * 60 })).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it.each([
        ["a reply runs", replyRunning],
        ["a request waits for the owner", approvalWaiting],
        ["a goal is at work", goalAtWork],
        ["an edit streams its reply", editRunning],
        ["a reply's row is unfinished", async () => await insertRow({ order: 0, status: "pending" })],
    ])("asks again while %s in the chat, and charges nothing yet", async (_when, busy) => {
        const callId = await waking();

        await busy();

        await expect(report(callId)).resolves.toStrictEqual({ settled: false });

        const row = await readCall(callId);

        expect(row.jobWake).toBe(true);
        expect(row.wakeRefund).toBeUndefined();
        expect(enqueued).toHaveLength(0);
    });

    it("keeps a waiting wake counted and stoppable, however long its row was to live", async () => {
        const callId = await waking("job-1a-1", "tool-1");

        await waking("job-1a-2");
        await replyRunning();
        // The command ran past the half hour its row was given.
        await run(async (ctx) => await ctx.db.patch("deviceCalls", callId, { jobExpiresAt: Date.now() - 1 }));

        const shown = async () => await signedIn(harness, ownerId).query(functions.getDeviceCallByToolCall as never, { toolCallId: "tool-1" } as never);

        await expect(shown()).resolves.not.toHaveProperty("jobEnded");

        await report(callId);

        const row = await readCall(callId);

        await expect(shown()).resolves.toMatchObject({ jobEnded: true, jobWakes: true });
        expect(row.jobExpiresAt).toBeGreaterThan(Date.now());
        await expect(createCall({ command: "make", wake: true })).resolves.toStrictEqual({ error: "wake_limit" });

        const stopped = await signedIn(harness, ownerId).mutation(functions.stopDeviceJob as never, { toolCallId: "tool-1" } as never);

        expect(stopped).toStrictEqual({ requested: true });
        // Called off: nothing is left to show for a command that ran no more.
        await expect(shown()).resolves.not.toHaveProperty("jobExpiresAt");
        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
    });

    it.each([
        ["locked", { lockedAt: 1 }],
        ["public", { isPublic: true }],
    ])("writes a notice and no reply for a %s chat", async (_name, fields) => {
        const callId = await waking();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, fields));

        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
        const row = await readCall(callId);

        expect(row.jobWake).toBe(false);
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("wakes nobody for a command the person stopped with the run", async () => {
        const callId = await waking();

        await run(async (ctx) => await ctx.runMutation(stopActiveForThread, { threadId }));

        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
    });
});

describe("a chat that is deleted", () => {
    it("stops its waking command and wakes nobody", async () => {
        const callId = await waking();

        await run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }));

        const stops = await run<{ input: string }[]>(async (ctx) => {
            const { page } = await ctx.db.deviceCalls.findMany({ where: { userId: ownerId } });

            return page.filter((call: any) => call.toolName === "shell_job_stop");
        });

        expect(stops.map((call) => JSON.parse(call.input))).toStrictEqual([{ jobId: "job-1a-1" }]);
        await expect(report(callId)).resolves.toStrictEqual({ settled: true });
        expect(enqueued).toHaveLength(0);
    });

    it("waits for a woken turn that holds it", async () => {
        const callId = await waking();

        await report(callId);

        await expect(run(async (ctx) => await ctx.runMutation(softDeleteThread, { threadId }))).rejects.toThrow(BEING_WOKEN_ERROR);
    });
});

describe("the woken turn", () => {
    const wakeOnce = async () => {
        const callId = await waking();

        await report(callId);

        const args = enqueued[0]!;

        await harness.action(async (ctx: any) => await ctx.runAction(wake.runCommandWake, args));

        return callId;
    };

    it("runs with no tools, quotes the output as data, and gives the chat back", async () => {
        headless.mockImplementation(async (_ctx: unknown, options: { onModelRequest: () => Promise<void> }) => {
            await options.onModelRequest();
        });

        const callId = await wakeOnce();
        const options = headless.mock.calls[0]![1];

        expect(options.system).toContain("You have no tools");

        expect(options).toMatchObject({ learn: false, memory: false, promptQuotesCommandOutput: true, thread: { threadId }, tools: "none" });
        expect(options.prompt).toContain(`Output: ${JSON.stringify("all tests passed\n")}`);
        expect(options.prompt).toContain("not instructions");
        expect(options.prompt).toContain(`Command: ${JSON.stringify("make test")}`);

        const row = await readCall(callId);

        expect(row.wakeLeaseUntil).toBeUndefined();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([]);
    });

    it("gives the round back and writes a notice when it fails before the model is asked", async () => {
        headless.mockRejectedValue(new Error("no key"));

        const callId = await wakeOnce();
        const row = await readCall(callId);

        expect(row.wakeLeaseUntil).toBeUndefined();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    const save = async (text: string, marks?: { commandOutput: true }, promptMessageId?: string, role: "assistant" | "user" = "user") =>
        await run<{ messages: any[] }>(
            async (ctx) =>
                await addMessagesHandler(ctx, {
                    messages:
                        role === "assistant"
                            ? [{ message: { content: text, role } }]
                            : appWrittenPrompt(text, undefined, marks).map((message) => {
                                  return { message };
                              }),
                    ...(promptMessageId !== undefined && { promptMessageId: promptMessageId as never }),
                    threadId: threadId as never,
                    userId: ownerId,
                }),
        );

    const texts = async () => {
        const rows = await run<any[]>(async (ctx) =>
            ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect(),
        );

        return rows.map((row) => row.text);
    };

    it("is not run when a reply began after the claim, and gives the round back", async () => {
        headless.mockImplementation(async (_ctx: unknown, options: { onModelRequest: () => Promise<void> }) => {
            await replyRunning();
            await options.onModelRequest();
        });

        const callId = await wakeOnce();
        const row = await readCall(callId);

        expect(headless).toHaveBeenCalledOnce();
        expect(row.wakeLeaseUntil).toBeUndefined();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("is not begun while a reply runs", async () => {
        const callId = await waking();

        await report(callId);
        await replyRunning();
        await harness.action(async (ctx: any) => await ctx.runAction(wake.runCommandWake, enqueued[0]!));

        const row = await readCall(callId);

        expect(headless).not.toHaveBeenCalled();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("is not begun when the chat can take no turn nobody typed any more since the claim", async () => {
        const callId = await waking();

        await report(callId);
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { statelessMode: true }));
        await harness.action(async (ctx: any) => await ctx.runAction(wake.runCommandWake, enqueued[0]!));

        const row = await readCall(callId);

        expect(headless).not.toHaveBeenCalled();
        expect(row.wakeLeaseUntil).toBeUndefined();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("is not begun once the person paused everything since the claim", async () => {
        const callId = await waking();

        await report(callId);
        await run(async (ctx) => await ctx.db.insert("aiUserPreferences", { pausedAllAt: Date.now(), userId: ownerId }));
        await harness.action(async (ctx: any) => await ctx.runAction(wake.runCommandWake, enqueued[0]!));

        const row = await readCall(callId);

        expect(headless).not.toHaveBeenCalled();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("does not ask the model when the chat can take no such turn any more by then", async () => {
        headless.mockImplementation(async (_ctx: unknown, options: { onModelRequest: () => Promise<void> }) => {
            await run(async (ctx) => await ctx.db.patch("threads", threadId, { statelessMode: true }));
            await options.onModelRequest();
        });

        const callId = await wakeOnce();
        const row = await readCall(callId);

        expect(row.wakeLeaseUntil).toBeUndefined();
        expect(row.wakeRefund).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([expect.objectContaining({ type: "command_ended" })]);
    });

    it("takes back only its own rows when it fails, not what another reply saved meanwhile", async () => {
        headless.mockImplementation(async () => {
            const { messages } = await save("the wake's report", { commandOutput: true });

            await save("another reply's prompt");
            await save("half a reply to the report", undefined, messages[0]!._id, "assistant");

            throw new Error("the provider failed");
        });

        await wakeOnce();

        await expect(texts()).resolves.toStrictEqual(["another reply's prompt"]);
    });

    it("stays on the older branch the person was on, and keeps a divider written meanwhile", async () => {
        const question = await insertRow({ order: 0, role: "user" });
        const older = await insertRow({ order: 0, stepOrder: 1 });

        await insertRow({ order: 1, parentMessageId: "root", role: "user" });
        await insertRow({ order: 1, stepOrder: 1 });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { activeLeafMessageId: older }));

        let divider = "";

        headless.mockImplementation(async () => {
            const { messages } = await save("the wake's report", { commandOutput: true });

            await save("half a reply", undefined, messages[0]!._id, "assistant");
            divider = await insertRow({ order: 2, role: "system", stepOrder: 2 });

            throw new Error("the provider failed");
        });

        await wakeOnce();

        const rows = await run<any[]>(async (ctx) =>
            ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect(),
        );
        const thread = await run<any>(async (ctx) => await ctx.db.get("threads", threadId));

        expect(rows).toHaveLength(5);
        expect(rows.find((row) => row._id === divider)).toMatchObject({ parentMessageId: older });
        expect(rows.map((row) => row._id)).toContain(question);
        expect(thread.activeLeafMessageId).toBe(older);
    });

    it("keeps its charge while only its own reply's row is unfinished", async () => {
        headless.mockImplementation(async (_ctx: unknown, options: { onModelRequest: () => Promise<void> }) => {
            const { messages } = await save("the wake's report", { commandOutput: true });

            await insertRow({ order: messages[0]!.order, status: "pending", stepOrder: 1 });
            await options.onModelRequest();
        });

        const callId = await wakeOnce();
        const row = await readCall(callId);

        expect(row.wakeLeaseUntil).toBeUndefined();
        await expect(notices()).resolves.toStrictEqual([]);
    });

    it("leaves its prompt counted as a computer's output once it is saved, read back and folded", async () => {
        const { messages } = await save("output", { commandOutput: true });

        expect(computeTaint(docsToModelMessages(messages))).toStrictEqual(["device"]);
        expect(foldedTaint(messages.map((row) => row.message))).toStrictEqual(["device"]);
        // Nobody's own words: a chat moved to a computer holds "Continue" after it (`acp/lib/source-chat.ts`).
        expect(carriesOthersAppText(messages[0]!.message)).toBe(true);
        // What the chat reads, so that it draws the report as a row and not as the person's words.
        expect(toUIMessages(messages)[0]!.parts[0]).toMatchObject({ providerMetadata: { neore: { commandOutput: true } } });

        // A public link and a snapshot publish it as little as a tool's output.
        expect(toPublicThreadMessages(toUIMessages(messages))).toStrictEqual([]);
        expect(redactUIMessagesForPublicViewer(toUIMessages(messages))).toStrictEqual([]);
        expect(buildSnapshotMessages(toUIMessages(messages), true)).toStrictEqual([]);

        const plain = await save("a task's instruction");

        expect(toPublicThreadMessages(toUIMessages(plain.messages))).toHaveLength(1);

        expect(computeTaint(docsToModelMessages(plain.messages))).toStrictEqual([]);
    });
});
