/**
 * Neore's own tools that start something (`acp/own-tools.ts`), through `POST /hosts/mcp`: a worker and a follow-up. Who is asked, what an approval creates and how
 * often, and that nothing started has more trust or reach than the agent that asked. The harness is one database for every shard, so a refusal of another
 * account is proved by an explicit owner comparison.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakes, FOLDER, pair, type Paired, type Row, run, seedSession, state, teardown } from "../../test/gateway-token-fixtures";
import type { Id } from "../_generated/dataModel";

vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return await fixtures.internalMock(await importOriginal());
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.jobQueueMock(await importOriginal());
});
vi.mock("../lib/cross-shard", async () => {
    const fixtures = await import("../../test/gateway-token-fixtures");

    return fixtures.crossShardMock();
});

const { ownToolsFixtures } = await import("../../test/own-tools-fixtures");
const { call, output, post, ready, reset, turn, turnOn } = await ownToolsFixtures();
const { finishHostTurn } = await import("./lib/finish");
const { openHostSession } = await import("./lib/start-session");
const { createFollowUpFromComputer } = await import("../chat/follow-ups");
const { createRun, finishRun, postRunResult } = await import("../sub-agents/functions");
const { MIN_ASKING_START_PROTOCOL } = await import("../devices/lib/constants");
const { updateDeviceManifest } = await import("../devices/functions");
const { signDevicePayload } = await import("../devices/lib/signing");
const { listBuiltInTools } = await import("../chat/lib/tool-builder");
const { PUBLIC_LOOKUP_TOOLS, SUB_AGENT_MAX_PER_RUN } = await import("../sub-agents/logic");
const { claimRound } = await import("../tasks/internal");
const { getTaskRunLimits } = await import("../tasks/scope");

const VOUCHED = { ownWordsTurnId: "t1" };
const WORKER = { task: "Compare the two parsers and say which is faster.", where: "cloud" };
const HERE = { ...WORKER, where: "this_computer" };
const REMINDER = {
    instructions: "Ask whether the migration ran.",
    kind: "reminder",
    title: "Migration",
    when: new Date(Date.now() + 86_400_000).toISOString(),
};
const TASK = { cron: "0 8 * * 1", instructions: "Say what changed in Node.js this week.", kind: "task", timezone: "Europe/Berlin", title: "Node.js news" };

const BOTH = [
    ["start_worker", WORKER],
    ["schedule_follow_up", REMINDER],
] as const;

const rows = async (table: string): Promise<Row[]> => await run(async (ctx) => await ctx.db.query(table).collect());

/** The one row of a table. */
const onlyRow = async (table: string): Promise<Row> => {
    const all = await rows(table);

    expect(all, table).toHaveLength(1);

    return all[0] as Row;
};

/** The row of a table that belongs to this chat. */
const rowOfChat = async (table: string, threadId: string): Promise<Row | undefined> => {
    const all = await rows(table);

    return all.find((row) => row.threadId === threadId);
};

const choose = async (modes: Record<string, string>) =>
    await run(
        async (ctx) =>
            await ctx.db.insert("aiUserPreferences", {
                toolPermissions: Object.fromEntries(Object.entries(modes).map(([name, mode]) => [`builtin:${name}`, mode])),
                userId: state.owner,
            }),
    );

/** The person's setting for follow-ups, beside the switch that made the row. */
const followUps = async (followUpsEnabled: boolean) =>
    await run(async (ctx) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId: state.owner } });

        await ctx.db.patch("userSettings", settings._id, { followUpsEnabled });
    });

/** The computer says it is there, and offers the agent and folder of the seeded session. */
const online = async (device: Paired, hostProtocol = MIN_ASKING_START_PROTOCOL) => {
    const offer = { agentKey: "neore", agentLabel: "Neore", folderId: FOLDER, folderLabel: "neore" };
    const payload = JSON.stringify({
        acpOffers: [offer],
        deviceId: device.deviceId,
        issuedAt: Date.now(),
        kind: "manifest",
        protocol: hostProtocol,
        tools: [],
        v: 1,
    });

    await state.harness
        .withIdentity({ userId: device.userId } as never)
        .mutation(
            updateDeviceManifest as never,
            { deviceId: device.deviceId, payload, signature: await signDevicePayload(device.secret, "manifest", payload) } as never,
        );
};

/** The write behind `start_worker`, as it runs after the admission and the gate. */
const startNow = async (threadId: string, over: Row = {}): Promise<Row> =>
    (await run(
        async (ctx) =>
            await ctx.runMutation(createRun, {
                dispatchedBy: "lead",
                fromComputer: { turnId: "t1", wasAsked: true },
                leadTools: [...PUBLIC_LOOKUP_TOOLS],
                parentThreadId: threadId,
                persistent: true,
                task: WORKER.task,
                toolCallId: `host-mcp:${String(Math.random())}`,
                userId: state.owner,
                ...over,
            }),
    )) as Row;

/** A chat with both tools there, in a turn the person's own words began. */
const begun = async (): Promise<{ device: Paired; threadId: string }> => {
    const opened = await ready();

    await followUps(true);
    await turn(opened.threadId);

    return opened;
};

const patchSession = async (fields: Row) =>
    await run(async (ctx) => {
        const session = await ctx.db.acpSessions.findFirst({ where: { hostSessionId: "s1" } });

        await ctx.db.patch("acpSessions", session._id, fields);
    });

/** Asks, and runs what was approved. */
const approve = async (device: Paired, tool: string, input: Row, fields: Row = VOUCHED): Promise<{ json: Row; status: number }> => {
    const asked = await call(device, tool, input, fields);

    expect(asked.json).toMatchObject({ outcome: "ask", server: "Neore" });

    return await call(device, tool, input, { ...fields, approved: asked.json.fingerprint });
};

const namesOf = async (device: Paired, sessionId?: string): Promise<string[]> => {
    const { json } = await post(device, { request: "tools", server: "neore" }, sessionId);

    return (json.tools as Row[]).map((tool) => tool.name as string);
};

const nothingStarted = async () => {
    for (const table of ["subAgentRuns", "tasks", "triggers"]) {
        expect(await rows(table), table).toEqual([]);
    }
};

beforeEach(reset);
afterEach(teardown);

describe("what both have in common", () => {
    it("is nothing of it while the switch is off", async () => {
        const { device } = await begun();

        await turnOn(false);

        for (const [name, input] of BOTH) {
            await expect(call(device, name, input, VOUCHED)).resolves.toEqual({ json: { error: "server_not_allowed" }, status: 403 });
        }

        await nothingStarted();
    });

    it("is refused in a turn an admin acting as the person began", async () => {
        const { device, threadId } = await ready();

        await followUps(true);
        await turn(threadId, "t1", { impersonated: true });

        for (const [name, input] of BOTH) {
            await expect(call(device, name, input, VOUCHED)).resolves.toEqual({ json: { error: "not_allowed" }, status: 403 });
        }

        await nothingStarted();
    });

    it("is out of reach of another account's computer, and of a chat whose organization caps its agents", async () => {
        const { device, threadId } = await begun();
        const stranger = await pair(state.other);

        await turnOn(true, state.other);

        for (const [name, input] of BOTH) {
            await expect(call(stranger, name, input, VOUCHED)).resolves.toEqual({ json: { error: "unknown_session" }, status: 403 });
        }

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { organizationId: "gone" }));

        for (const [name, input] of BOTH) {
            await expect(call(device, name, input, VOUCHED)).resolves.toEqual({ json: { error: "organization_cap" }, status: 403 });
        }

        await nothingStarted();
    });

    it("is not there, an approval brought along included, in a session an API key, a webhook or a schedule wrote to, nor where the person set it to Off", async () => {
        const { device } = await begun();
        const approvals = new Map<string, unknown>();

        for (const [name, input] of BOTH) {
            const { json } = await call(device, name, input, VOUCHED);

            approvals.set(name, json.fingerprint);
        }

        const refused = async () => {
            const names = await namesOf(device);

            for (const [name, input] of BOTH) {
                expect(names).not.toContain(name);
                await expect(call(device, name, input, { ...VOUCHED, approved: approvals.get(name) })).resolves.toEqual({
                    json: { outcome: "refused" },
                    status: 200,
                });
            }
        };

        await patchSession({ originPrompted: true });
        await refused();
        await patchSession({ originPrompted: null });
        await choose({ delegateToSubAgent: "off", scheduleFollowUp: "off" });
        await refused();
        await nothingStarted();
    });

    it("is not there for a worker's own agent, so agents never start agents without end", async () => {
        const { device, threadId } = await begun();

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { tags: ["sub-agent", "worker"] }));

        const names = await namesOf(device);

        for (const [name, input] of BOTH) {
            expect(names).not.toContain(name);
            await expect(call(device, name, input, VOUCHED)).resolves.toMatchObject({ json: { outcome: "refused" } });
        }

        await nothingStarted();
    });

    it("creates once for one approval and one signed call, and never for another input", async () => {
        const { device } = await begun();

        for (const [name, input] of BOTH) {
            const asked = await call(device, name, input, VOUCHED);
            const approved = { ...VOUCHED, approved: asked.json.fingerprint, nonce: `once-${name}` };
            const other = name === "start_worker" ? { ...input, task: "Something else" } : { ...input, instructions: "Something else" };

            await expect(call(device, name, other, approved)).resolves.toMatchObject({ json: { outcome: "ask" } });
            await expect(call(device, name, input, { ...approved, nonce: `twice-${name}` })).resolves.toMatchObject({ json: { outcome: "ran" } });
            await expect(call(device, name, input, { ...approved, nonce: `twice-${name}` })).resolves.toEqual({ json: { error: "replayed" }, status: 403 });
        }

        expect(await rows("subAgentRuns")).toHaveLength(1);
        expect(await rows("triggers")).toHaveLength(1);
    });
});

describe("a worker", () => {
    it("is asked about by default, and runs in the cloud with the public lookups alone, its task the agent's text", async () => {
        const { device, threadId } = await begun();
        const started = await approve(device, "start_worker", { ...WORKER, name: "Parsers" });

        expect(output(started)).toMatchObject({ status: "started" });

        const worker = await onlyRow("subAgentRuns");

        expect(worker).toMatchObject({
            depth: 1,
            dispatchedBy: "lead",
            mode: "worker",
            parentThreadId: threadId,
            runner: { kind: "headless" },
            task: WORKER.task,
            toolAllowlist: [...PUBLIC_LOOKUP_TOOLS],
            userId: state.owner,
        });
        expect(worker.leadOnComputer).toBe(true);
        // No id of a message and no mark of typing: nothing reads the task as the person's own words.
        expect(worker.clientId).toBeUndefined();
        expect(worker.ownWords).toBeUndefined();
        expect(fakes.jobs.map((job) => job.args)).toEqual([{ runId: worker._id }]);
    });

    it("has lookups that exist, and none that reads something of the person's or starts an agent", () => {
        const known = new Set(listBuiltInTools().map((tool) => tool.name as string));

        expect(PUBLIC_LOOKUP_TOOLS.filter((name) => !known.has(name))).toEqual([]);
        expect([...PUBLIC_LOOKUP_TOOLS]).toEqual(["academicSearch", "codeSearch", "dateTime", "retrieve", "webSearch"]);
    });

    it("starts unasked only in the cloud, on the person's Auto, in a turn their own words began", async () => {
        const { device, threadId } = await begun();

        await choose({ delegateToSubAgent: "auto" });

        await expect(call(device, "start_worker", WORKER)).resolves.toMatchObject({ json: { outcome: "ask" } });
        await expect(call(device, "start_worker", HERE, VOUCHED)).resolves.toMatchObject({ json: { outcome: "ask" } });
        await nothingStarted();
        await expect(call(device, "start_worker", WORKER, VOUCHED)).resolves.toMatchObject({ json: { outcome: "ran" } });

        // A webhook's turn, before its mark is on the session.
        await turn(threadId, "t2", { origin: { marksSession: false, of: { id: "e1", kind: "unattended", name: "Issues", source: "webhook" } } });
        await expect(call(device, "start_worker", WORKER, { ownWordsTurnId: "t2" })).resolves.toMatchObject({ json: { outcome: "refused" } });
        expect(await rows("subAgentRuns")).toHaveLength(1);
    });

    it("runs on this computer with the session's own agent and folder, marked as untrusted text and never as the person's words", async () => {
        const { device, threadId } = await begun();

        await online(device);

        const started = await approve(device, "start_worker", HERE);

        expect(output(started)).toMatchObject({ status: "started" });

        const worker = await onlyRow("subAgentRuns");
        const session = await rowOfChat("acpSessions", worker.childThreadId);

        expect(worker).toMatchObject({ parentThreadId: threadId, runner: { deviceId: device.deviceId, kind: "host" } });
        expect(worker.toolAllowlist).toBeUndefined();
        expect(session).toMatchObject({ agentKey: "neore", deviceId: device.deviceId, folderId: FOLDER, userId: state.owner });
        expect(session?.taintedBy).toEqual(expect.arrayContaining(["web", "mcp", "files"]));

        const stream = await rowOfChat("persistentStreams", worker.childThreadId);

        expect(stream).toBeDefined();
        expect(stream?.hostOwnWords).toBeUndefined();
    });

    it("opens in the mode in which its agent asks, in every session of its chat, and not at all where the app is too old to see to it", async () => {
        const { device } = await begun();

        await online(device, MIN_ASKING_START_PROTOCOL - 1);
        await expect(approve(device, "start_worker", HERE)).resolves.toMatchObject({
            json: { result: { isError: true, structuredContent: { message: expect.stringContaining("out of date"), status: "refused" } } },
        });
        await nothingStarted();

        await run(async (ctx) => await ctx.db.patch("devices", device.deviceId, { hostProtocol: MIN_ASKING_START_PROTOCOL }));
        await approve(device, "start_worker", HERE);

        const worker = await onlyRow("subAgentRuns");
        const session = await rowOfChat("acpSessions", worker.childThreadId);
        const calls = await rows("deviceCalls");
        const started = calls.find((row) => row.toolName === "acp_start" && row.threadId === worker.childThreadId);

        expect(session?.asks).toBe(true);

        // So does the next session of the chat, whoever opens it and whatever they say.
        await run(async (ctx) => {
            const row = await ctx.db.devices.findFirst({ where: { _id: device.deviceId } });

            await openHostSession(
                ctx,
                {
                    device: row,
                    hostSessionId: "next",
                    offer: row.acpOffers[0],
                    origin: undefined,
                    originPrompted: false,
                    threadId: worker.childThreadId,
                    userId: state.owner,
                },
                Date.now(),
            );
        });

        const sessions = await rows("acpSessions");

        expect(sessions.filter((row) => row.threadId === worker.childThreadId).map((row) => row.asks)).toEqual([true, true]);
        expect(JSON.parse(started?.input as string)).toMatchObject({ asks: true });
    });

    it("says so when this computer cannot take one, and starts nothing", async () => {
        const { device } = await begun();
        const refused = await approve(device, "start_worker", HERE);

        expect(refused.json).toMatchObject({ result: { isError: true, structuredContent: { status: "refused" } } });
        await nothingStarted();
    });

    it("is one of a bounded number a turn, however fast they end, and the next message of the person starts a new count", async () => {
        const { device, threadId } = await begun();

        await choose({ delegateToSubAgent: "auto" });

        const patchRuns = async (fields: Row) =>
            await run(async (ctx) => {
                const all: Row[] = await ctx.db.query("subAgentRuns").collect();

                await Promise.all(all.map(async (row) => await ctx.db.patch("subAgentRuns", row._id, fields)));
            });

        for (let index = 0; index < SUB_AGENT_MAX_PER_RUN; index += 1) {
            await expect(call(device, "start_worker", WORKER, VOUCHED)).resolves.toMatchObject({
                json: { result: { structuredContent: { status: "started" } } },
            });
            await patchRuns({ status: "succeeded" });
        }

        await expect(call(device, "start_worker", WORKER, VOUCHED)).resolves.toMatchObject({
            json: { result: { isError: true, structuredContent: { message: expect.stringContaining("at most 5 workers"), status: "refused" } } },
        });
        expect(await rows("subAgentRuns")).toHaveLength(SUB_AGENT_MAX_PER_RUN);

        // The runs before it are older than the turn that begins now.
        await patchRuns({ createdAt: 1 });
        await turn(threadId, "t2");
        await expect(call(device, "start_worker", WORKER, { ownWordsTurnId: "t2" })).resolves.toMatchObject({
            json: { result: { structuredContent: { status: "started" } } },
        });
    });

    it("takes no computer, agent, folder, role or tool from the agent", async () => {
        const { device } = await begun();

        for (const input of [
            { ...WORKER, host: { agentKey: "claude", deviceId: "d", folderId: "f" } },
            { ...WORKER, tools: ["shellExecution"] },
            { ...WORKER, role: "review" },
            { ...WORKER, where: "my_server" },
            { task: WORKER.task },
            { ...WORKER, task: "" },
        ]) {
            await expect(call(device, "start_worker", input, VOUCHED)).resolves.toMatchObject({
                json: { outcome: "ran", result: { isError: true, structuredContent: { status: "bad_input" } } },
            });
        }

        await nothingStarted();
    });

    it("is decided again by the write: by the turn that runs then, whoever began it, and by the chat it is", async () => {
        const { threadId } = await begun();

        // One the person was asked about needs a turn; one on their Auto needs their own words.
        const isOver = { error: expect.stringContaining("is over") };
        const at = (turnId: string, wasAsked = true) => {
            return { fromComputer: { turnId, wasAsked } };
        };

        await turn(threadId, "t2", { ownWords: false });
        await expect(startNow(threadId, at("t2", false))).resolves.toMatchObject(isOver);
        // The turn it was admitted in, and no other; a call that says none is none.
        await expect(startNow(threadId, at("t1"))).resolves.toMatchObject(isOver);
        await expect(startNow(threadId, { fromComputer: undefined })).resolves.toMatchObject(isOver);
        await turn(threadId, "t3", { impersonated: true });
        await expect(startNow(threadId, at("t3"))).resolves.toMatchObject(isOver);
        await turn(threadId, "t4", { origin: { marksSession: false, of: { id: "k1", kind: "api_key", name: "CI" } } });
        await expect(startNow(threadId, at("t4"))).resolves.toMatchObject(isOver);

        const last = await turn(threadId, "t5");
        const own = at("t5");

        // Locked after the call was admitted.
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: 1 }));
        await expect(startNow(threadId, own)).resolves.toMatchObject({ error: expect.stringContaining("locked") });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { lockedAt: null }));

        // Another account's, by its own id.
        await expect(startNow(threadId, { ...own, userId: state.other })).resolves.toMatchObject({ error: expect.stringContaining("Only the owner") });

        await run(async (ctx) => await ctx.db.patch("threads", threadId, { tags: ["sub-agent", "worker"] }));
        await expect(startNow(threadId, own)).resolves.toMatchObject({ error: expect.stringContaining("cannot start workers") });
        await run(async (ctx) => {
            await ctx.db.patch("threads", threadId, { tags: ["chat", "host"] });
            await ctx.db.patch("persistentStreams", last, { status: "done" });
        });
        await expect(startNow(threadId, own)).resolves.toMatchObject(isOver);
        await nothingStarted();

        // A worker's chat that lost its tag is one by the run that made it.
        await run(async (ctx) => {
            await ctx.db.patch("persistentStreams", last, { status: "streaming" });
            await ctx.db.insert("subAgentRuns", {
                childThreadId: threadId,
                createdAt: 1,
                depth: 1,
                mode: "worker",
                parentThreadId: "p",
                status: "running",
                task: "x",
                updatedAt: 1,
                userId: state.owner,
            });
        });
        await expect(startNow(threadId, own)).resolves.toMatchObject({ error: expect.stringContaining("cannot start workers") });
    });

    it("stays out of the shared folder when its chat works in a worktree: it gets one of its own", async () => {
        const { device } = await begun();

        await online(device);
        await patchSession({ worktreeId: "0a1b2c3d" });
        await expect(approve(device, "start_worker", HERE)).resolves.toMatchObject({ json: { result: { structuredContent: { status: "started" } } } });

        const worker = await onlyRow("subAgentRuns");
        const session = await rowOfChat("acpSessions", worker.childThreadId);

        expect(session?.worktreeId).toEqual(expect.any(String));
        expect(session?.worktreeId).not.toBe("0a1b2c3d");
    });

    it("posts its result in the chat for the person, once the agent's turn there is over", async () => {
        const { device, threadId } = await begun();

        await approve(device, "start_worker", WORKER);

        const { _id: runId } = await onlyRow("subAgentRuns");
        const posted = async (): Promise<string[]> => {
            const messages = await rows("messages");

            return messages.filter((row) => row.threadId === threadId).map((row) => JSON.stringify(row.message.content));
        };

        await run(async (ctx) => {
            await ctx.db.patch("subAgentRuns", runId, { startedAt: 2, status: "running" });
            await finishRun(ctx, runId as Id<"subAgentRuns">, { kind: "succeeded", result: "The second one." });
            // However often it was looked at: a turn on a computer goes on for hours.
            await postRunResult(ctx, runId as Id<"subAgentRuns">, 1000);
        });
        expect(await posted()).toEqual([]);

        const live = await onlyRow("persistentStreams");

        expect(live.hostHoldsResults).toBe(true);

        // One that timed out may be taken up again by its computer: nothing is written behind it meanwhile.
        await run(async (ctx) => {
            await ctx.db.patch("persistentStreams", live._id, { hostEndReason: "timeout", status: "timeout" });
            await postRunResult(ctx, runId as Id<"subAgentRuns">, 1000);
        });
        expect(await posted()).toEqual([]);

        // Not for good: the computer may be gone.
        await run(async (ctx) => {
            await ctx.db.patch("persistentStreams", live._id, { expiresAt: Date.now() - 31 * 60_000 });
            await expect(postRunResult({ ...ctx, scheduler: ctx.scheduler }, runId as Id<"subAgentRuns">, 1000)).resolves.toBe(true);
        });
        expect(await posted()).toHaveLength(1);
    });

    it("has its result looked at as soon as the turn that held it ends", async () => {
        const { device, threadId } = await begun();

        await approve(device, "start_worker", WORKER);

        const { _id: runId } = await onlyRow("subAgentRuns");
        const live = await onlyRow("persistentStreams");
        const posted = async (): Promise<number> => {
            const messages = await rows("messages");

            return messages.filter((row) => row.threadId === threadId && JSON.stringify(row.message.content).includes("The second one.")).length;
        };

        await run(async (ctx) => {
            await ctx.db.patch("subAgentRuns", runId, { startedAt: 2, status: "running" });
            await finishRun(ctx, runId as Id<"subAgentRuns">, { kind: "succeeded", result: "The second one." });
            await postRunResult(ctx, runId as Id<"subAgentRuns">, 1000);
        });

        const waiting = await onlyRow("subAgentRuns");

        // The end of the turn has it looked at right away.
        await run(async (ctx) => {
            await finishHostTurn(ctx, await ctx.db.get("persistentStreams", live._id), { reason: "finished" }, Date.now());
        });

        const released = await onlyRow("subAgentRuns");

        expect(released.postCheckAt).toBeLessThan(waiting.postCheckAt);

        await run(async (ctx) => await postRunResult(ctx, runId as Id<"subAgentRuns">, 1));
        expect(await posted()).toBe(1);
    });
});

const NOT_THEIR_WORDS = {
    json: { outcome: "ran", result: { isError: true, structuredContent: { message: expect.stringContaining("person's own message"), status: "refused" } } },
};

describe("a follow-up", () => {
    it("is there only with the person's own setting for follow-ups on, also for a session not saved yet", async () => {
        const { device } = await begun();

        expect(await namesOf(device)).toContain("schedule_follow_up");
        expect(await namesOf(device, "typed-here")).toContain("schedule_follow_up");

        await followUps(false);

        expect(await namesOf(device)).not.toContain("schedule_follow_up");
        expect(await namesOf(device, "typed-here")).not.toContain("schedule_follow_up");
        await expect(call(device, "schedule_follow_up", REMINDER, VOUCHED)).resolves.toMatchObject({ json: { outcome: "refused" } });
        await nothingStarted();
    });

    it("is asked about whatever the person set, and a reminder is stored as it was shown, on a model of the cloud", async () => {
        const { device, threadId } = await begun();

        await choose({ scheduleFollowUp: "auto" });
        await run(async (ctx) => await ctx.db.patch("threads", threadId, { model: "neore", permissionMode: "full" }));

        const created = await approve(device, "schedule_follow_up", REMINDER);

        expect(output(created)).toMatchObject({ at: REMINDER.when, status: "created" });

        const trigger = await onlyRow("triggers");
        const { DEFAULT_CHAT_MODEL } = await import("@neore/ai/constants");

        expect(trigger).toMatchObject({
            createdBy: "agent",
            enabled: true,
            fromComputer: true,
            inputTemplate: REMINDER.instructions,
            model: DEFAULT_CHAT_MODEL,
            name: REMINDER.title,
            sourceThreadId: threadId,
            userId: state.owner,
        });
        expect(trigger.computerAgent).toBeUndefined();
    });

    it("gives a recurring task's runs the public lookups alone", async () => {
        const { device } = await begun();

        await approve(device, "schedule_follow_up", TASK);

        const task = await onlyRow("tasks");

        expect(task.fromComputer).toBe(true);

        // The limit goes with an edit that takes it away; what the runs get does not.
        await run(async (ctx) => await ctx.db.patch("tasks", task._id, { activeCycle: "c1", scope: null, status: "queued" }));
        await expect(run(async (ctx) => await ctx.runQuery(getTaskRunLimits, { taskId: task._id, userId: state.owner }))).resolves.toMatchObject({
            tools: [...PUBLIC_LOOKUP_TOOLS],
        });
        await expect(
            run(async (ctx) => await ctx.runMutation(claimRound, { cycle: "c1", origin: "schedule", round: 0, taskId: task._id })),
        ).resolves.toMatchObject({ fromComputer: true });

        expect(task).toMatchObject({
            createdBy: "agent",
            cronExpression: TASK.cron,
            instructions: TASK.instructions,
            scope: { tools: [...PUBLIC_LOOKUP_TOOLS] },
        });
        expect(task.computerAgent).toBeUndefined();
        expect(task.codingAgent).toBeUndefined();
    });

    it.each([
        ["nobody vouched for", { ownWords: false }, {}],
        ["in a session another chat's text reached", {}, { taintedBy: ["web"] }],
        ["in a forked or loaded session", {}, { restored: true }],
    ])("is refused in a turn %s, and nobody is asked", async (_name, over, session) => {
        const { device, threadId } = await ready();

        await followUps(true);
        await turn(threadId, "t1", over);
        await patchSession(session);

        await expect(call(device, "schedule_follow_up", REMINDER, VOUCHED)).resolves.toMatchObject(NOT_THEIR_WORDS);
        // Nor by the write itself.
        await expect(
            run(
                async (ctx) =>
                    await ctx.runMutation(createFollowUpFromComputer, { ...REMINDER, threadId, toolCallId: "c1", turnId: "t1", userId: state.owner }),
            ),
        ).resolves.toMatchObject({ status: "refused" });
        await nothingStarted();
    });

    it("is refused when the computer does not vouch for the turn, as after a quote that only it knows of", async () => {
        const { device } = await begun();

        await expect(call(device, "schedule_follow_up", REMINDER)).resolves.toMatchObject(NOT_THEIR_WORDS);
        await expect(call(device, "schedule_follow_up", REMINDER, { ownWordsTurnId: "t0" })).resolves.toMatchObject(NOT_THEIR_WORDS);
        await nothingStarted();
    });

    it("is not set up once the turn it was asked in is over", async () => {
        const { device } = await begun();
        const asked = await call(device, "schedule_follow_up", REMINDER, VOUCHED);

        await run(async (ctx) => {
            const [stream] = await ctx.db.query("persistentStreams").collect();

            await ctx.db.patch("persistentStreams", stream._id, { status: "done" });
        });
        await expect(call(device, "schedule_follow_up", REMINDER, { ...VOUCHED, approved: asked.json.fingerprint })).resolves.toMatchObject({
            json: { result: { isError: true, structuredContent: { status: "refused" } } },
        });
        await nothingStarted();
    });

    it("is asked about only when it could be stored as it reads: no secret, hidden character or impossible time", async () => {
        const { device } = await begun();

        for (const input of [
            { ...REMINDER, instructions: `Use ghp_${"a1B2".repeat(9)}` },
            { ...REMINDER, instructions: "Ask \u{202E}neht" },
            { ...REMINDER, when: "2020-01-01T00:00:00Z" },
            { ...REMINDER, cron: "0 8 * * 1" },
            { ...TASK, cron: "* * * * *" },
            { ...TASK, timezone: undefined },
        ]) {
            await expect(call(device, "schedule_follow_up", input, VOUCHED)).resolves.toMatchObject({
                json: { outcome: "ran", result: { isError: true, structuredContent: { status: "bad_input" } } },
            });
        }

        await nothingStarted();
    });
});

describe("another of the person's chats", () => {
    it("is not what a worker or a follow-up is filed under: each is the verified session's own", async () => {
        const { device, threadId } = await begun();
        const { threadId: elsewhere } = await seedSession(device, "s2", { organization: "none" });

        await approve(device, "start_worker", WORKER);
        await approve(device, "schedule_follow_up", REMINDER);

        await expect(onlyRow("subAgentRuns")).resolves.toMatchObject({ parentThreadId: threadId });
        await expect(onlyRow("triggers")).resolves.toMatchObject({ sourceThreadId: threadId });
        expect(threadId).not.toBe(elsewhere);
    });
});
