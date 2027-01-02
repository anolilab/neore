/**
 * A task that a coding agent on the person's own computer works on: who may set one up, what goes to the computer, what a slot does that the computer cannot use, and how a
 * run ends. Against the real start and send, and the computer's own posts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CODEX, OFFERS, type Row, state } from "../../test/key-chat-fixtures";
import { signedIn, signedInNotOwn } from "../../test/signed-in";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { MIN_UNATTENDED_PROTOCOL } from "../devices/lib/constants";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.authHelpersMock(await importOriginal());
});
vi.mock("../_generated/internal", async (importOriginal) => {
    const fixtures = await import("../../test/key-chat-fixtures");

    return fixtures.internalMock(await importOriginal());
});

// The organization's rules live in D1 tables with their own suites.
const { organization } = vi.hoisted(() => {
    return { organization: { allows: true } };
});

vi.mock("../auth/lib/permission-cap-read", async (importOriginal) => {
    return { ...(await importOriginal<object>()), organizationAllowsUnattendedRuns: async () => organization.allows };
});
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return { ...(await importOriginal<object>()), getMemberByOrganizationAndUser: vi.fn().mockResolvedValue({ role: "member" }) };
});

const { keyChatFixtures } = await import("../../test/key-chat-fixtures");
const { callsOf, clear, envelopeOf, insertUser, internally, newestSession, patch, post, report, reset, rows, run, settle, typed } = await keyChatFixtures();
const devices = await import("../devices/functions");
const { onAcpCallEnded } = await import("../acp/lib/calls");
const { expireHostStream } = await import("../acp/lib/reap");
const { ANSWER_MINUTES } = await import("../acp/lib/constants");
const { applyHostEvents, raiseHostPermissionAlert, runWaitsText } = await import("../acp/ingest");
const { readKeyRun } = await import("../acp/key-runs");
const { stopHostTurn } = await import("../acp/lib/finish");
const { hostPermissionPushNames } = await import("../notifications/phone-content");
const tasks = await import("./functions");
const { insertTask } = tasks;
const { OWN_SIGN_IN_ONLY } = await import("./worker");
const { refuseComputerRound, startComputerRound } = await import("./computer-start");
const { HOST_START_CODES, OUTDATED_NOTICE, startCodeOf } = await import("../acp/lib/start");
const { setEverythingPaused } = await import("../chat/pause-scope");
const { collectTasksForExport } = await import("./gdpr");
const { checkDueTasks, claimRound, completeRound } = await import("./internal");
const { taskRevision } = await import("./revision");
const { CLEAN_UP } = await import("../acp/lib/run-place");
const { MAX_RUNS_A_DAY } = await import("../acp/lib/run-facts");
const { endHostThread } = await import("../acp/lib/thread-removed");

const SWITCH_ID = "cd".repeat(16);
const PLACE = { agentKey: "claude", folderId: "f1" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The computer as it reports itself: the pair may be started without the person, and has `left` places for worktrees. */
const reportOn = async (fields: Row = {}, left = 10): Promise<void> =>
    await report({
        acpOffers: OFFERS.map((offer) => {
            return { ...offer, worktrees: true, worktreesLeft: left };
        }),
        protocol: MIN_UNATTENDED_PROTOCOL,
        unattended: [{ ...PLACE, switchId: SWITCH_ID }],
        ...fields,
    });

const FIELDS = { dependsOn: [], instructions: "Update the packages", title: "Nightly update" };
const chosen = () => {
    return { ...PLACE, deviceId: state.deviceId };
};
const own = () => signedIn(state.harness, state.ownerId);
const create = async (fields: Row = {}): Promise<string> => {
    const { taskId } = (await own().mutation(tasks.createTask as never, { ...FIELDS, computerAgent: chosen(), ...fields } as never)) as { taskId: string };

    return taskId;
};
const taskOf = async (taskId: string): Promise<Row> => {
    const [task] = await rows("tasks", { _id: taskId });

    return task as Row;
};
const board = async (taskId: string): Promise<Row> => {
    const { tasks: all } = (await own().query(tasks.getTaskBoard as never, {} as never)) as { tasks: Row[] };

    return all.find((task) => task._id === taskId) as Row;
};
const history = async (taskId: string): Promise<Row[]> => (await own().query(tasks.getTaskRuns as never, { taskId } as never)) as Row[];
const notices = async (): Promise<Row[]> => await rows("notifications", { userId: state.ownerId });

/** One look of the runner at the queued round, as the jobs queue delivers it (`execute.ts#runTaskRound`): the claim, the start, and what a refused start leaves. */
const deliver = async (taskId: string, origin = "schedule"): Promise<void> => {
    const { activeCycle: cycle } = await taskOf(taskId);
    const claim = (await internally(claimRound, { cycle, origin, round: 0, taskId })) as Row | null;

    if (claim === null) {
        return;
    }

    expect(claim).toEqual({ onComputer: true });

    try {
        await internally(startComputerRound, { cycle, origin, taskId });
    } catch (error) {
        await internally(refuseComputerRound, { code: startCodeOf(error), cycle, error: (error as Error).message, origin, taskId });
    }
};
const runNow = async (taskId: string): Promise<unknown> => await own().mutation(tasks.runTask as never, { taskId } as never);
/** The computer took every call that waited for it. */
const callsTaken = async (): Promise<void> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.deviceCalls.findMany({ where: { status: "pending" } });

        for (const { _id } of page) {
            await ctx.db.patch("deviceCalls", _id, { status: "completed" });
        }
    });
/** The turn and the chat of the one run a task has at work. */
const atWork = async (taskId: string): Promise<Row> => {
    const [round] = await rows("taskRuns", { status: "running", taskId });

    return { streamId: round!.computer.streamId, threadId: round!.threadId };
};
const pauses = async (): Promise<unknown> => await own().mutation(setEverythingPaused as never, { paused: true } as never);
/** The pause of everything ends, and what it held goes on (`chat/pause-release.ts`). */
const endsPause = async (): Promise<void> => {
    const [{ pausedAllAt }] = (await rows("aiUserPreferences", { userId: state.ownerId })) as [Row];

    await expect(own().mutation(setEverythingPaused as never, { paused: false, since: pausedAllAt } as never)).resolves.toEqual({ applied: true });
};
/** The slot of a task that repeats came. */
const comesDue = async (taskId: string): Promise<void> => {
    await patch("tasks", taskId, { nextRunAt: Date.now() - 1 });
    await internally(checkDueTasks, {});
};
/** A run at work: its turn and its chat. */
const started = async (): Promise<{ ids: Row; round: Row; taskId: string }> => {
    const taskId = await create({ cronExpression: "0 9 * * *" });

    await runNow(taskId);
    await deliver(taskId, "manual");

    const [round] = await rows("taskRuns", { taskId });

    return { ids: { streamId: round!.computer.streamId, threadId: round!.threadId }, round: round as Row, taskId };
};
const ends = async (ids: Row, end: Row, events: Row[] = [{ kind: "text", text: "All packages are new." }]): Promise<void> =>
    await post(ids, [{ kind: "turn_start", text: "x" }, ...events, { kind: "turn_end", reason: "finished", ...end }]);

beforeEach(async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 8), toFake: ["Date"] });
    organization.allows = true;
    jobsQueueMessages.length = 0;
    await reset();
    await reportOn();
});

afterEach(() => {
    state.harness.close();
    vi.useRealTimers();
});

describe("who sets up a task for an agent on a computer", () => {
    it("is the person in the app, and the task keeps the names of the agent, the computer and the folder", async () => {
        const taskId = await create();

        await expect(taskOf(taskId)).resolves.toMatchObject({
            computerAgent: { ...PLACE, agentLabel: "Claude Code", deviceId: state.deviceId, deviceName: "Laptop", folderLabel: "neore" },
        });
        await expect(board(taskId)).resolves.toMatchObject({ codingAgent: null, computerAgent: { deviceName: "Laptop" }, computerRun: null });
    });

    const callers = [
        ["an admin acting as them", async () => await signedInNotOwn(state.harness, state.ownerId, "impersonating")],
        ["their browser extension", async () => await signedInNotOwn(state.harness, state.ownerId, "extension")],
        // The public API runs the app's own functions as the key's owner, with no sign-in of the app.
        ["an API key", async () => state.harness.withIdentity({ userId: state.ownerId } as never)],
    ] as const;

    it.each(callers)("is not %s: no creating, changing, starting or taking up again, each with words", async (_who, asCaller) => {
        const taskId = await create({ cronExpression: "0 9 * * *" });
        const plain = await create({ computerAgent: undefined });
        const caller = await asCaller();
        const attempts: [unknown, Row][] = [
            [tasks.createTask, { ...FIELDS, computerAgent: chosen() }],
            [tasks.updateTask, { ...FIELDS, instructions: "Something else", taskId }],
            [tasks.updateTask, { ...FIELDS, computerAgent: null, taskId }],
            [tasks.updateTask, { ...FIELDS, computerAgent: chosen(), taskId: plain }],
            [tasks.runTask, { taskId }],
            [tasks.resumeTaskSchedule, { taskId }],
        ];
        const before = await rows("tasks");

        for (const [procedure, args] of attempts) {
            await expect(caller.mutation(procedure as never, args as never)).rejects.toThrow(OWN_SIGN_IN_ONLY);
        }

        await patch("tasks", taskId, { status: "needs_review" });
        await expect(caller.mutation(tasks.reviewTask as never, { decision: "retry", taskId } as never)).rejects.toThrow(OWN_SIGN_IN_ONLY);
        await patch("tasks", taskId, { status: "todo" });
        await expect(rows("tasks")).resolves.toEqual(before);
        expect(jobsQueueMessages).toHaveLength(0);
    });

    it("is not an agent's own tool, whatever it passes", async () => {
        const insert = async (extra: object): Promise<unknown> =>
            await run(
                async (ctx) =>
                    await insertTask(
                        ctx,
                        { agentOrigin: { sourceThreadId: "t", sourceToolCallId: "c" }, now: Date.now(), userId: state.ownerId },
                        { ...FIELDS, dependsOn: [], ...extra },
                    ),
            );

        await expect(insert({ computerAgent: chosen() })).rejects.toThrow(OWN_SIGN_IN_ONLY);
        await expect(rows("tasks")).resolves.toHaveLength(0);
        await expect(insert({})).resolves.toMatchObject({ recurring: false });
    });

    it("may still stop one from any sign-in", async () => {
        const { ids, taskId } = await started();
        const caller = await signedInNotOwn(state.harness, state.ownerId, "extension");

        await caller.mutation(tasks.cancelTask as never, { taskId } as never);
        await expect(rows("persistentStreams", { _id: ids.streamId })).resolves.toMatchObject([{ hostEndReason: "stopped" }]);
    });

    it.each<[string, () => Promise<void>, string]>([
        ["the switch is off", async () => await reportOn({ unattended: [] }), "switched off"],
        ["the app is too old", async () => await reportOn({ protocol: MIN_UNATTENDED_PROTOCOL - 1 }), "too old"],
        ["worktrees are off for the folder", async () => await reportOn({ acpOffers: OFFERS }), "Worktrees are off"],
        ["the agent is not approved there", async () => await reportOn({ acpOffers: [] }), "not approved"],
        ["the computer is kept to some projects", async () => await patch("devices", state.deviceId, { projectIds: [] }), "only be used in some projects"],
    ])("cannot choose a computer where %s, and is told why", async (_case, arrange, words) => {
        await arrange();
        await expect(create()).rejects.toThrow(words);
    });

    it("can choose a computer that is off, and none of somebody else's", async () => {
        await patch("devices", state.deviceId, { lastSeenAt: 1 });
        await expect(create()).resolves.toEqual(expect.any(String));

        const stranger = signedIn(state.harness, await insertUser());

        await expect(stranger.mutation(tasks.createTask as never, { ...FIELDS, computerAgent: chosen() } as never)).rejects.toThrow(
            "removed from your account",
        );
    });

    it.each<[string, Row]>([
        ["a model", { model: "openai/gpt-4.1-mini" }],
        ["a reasoning effort", { reasoningEffort: 50 }],
        ["a run destination", { cronExpression: "0 9 * * *", runDestination: "continue_thread" }],
        ["limits", { scope: { tools: [] } }],
        ["a cloud coding agent", { codingAgent: { agent: "codex", openPr: false, repoUrl: "https://github.com/a/b" } }],
        ["a check first", { cronExpression: "0 9 * * *", precheck: { sources: [{ kind: "page", url: "https://a.test" }] } }],
    ])("cannot give it %s as well", async (_what, fields) => {
        await expect(create(fields)).rejects.toThrow("cannot also have");
    });

    it("cannot name a slash command in the instructions", async () => {
        await expect(create({ instructions: "/deploy it" })).rejects.toThrow("slash command or a skill");
    });

    it("cannot save instructions that the signed call does not take, counted as they are written there", async () => {
        // Three bytes each: within the form's limit, and too long for the call.
        await expect(create({ instructions: "\u{66F4}".repeat(11_000) })).rejects.toThrow("too long to be sent to a computer");
        await expect(create({ instructions: "\u{66F4}".repeat(9000) })).resolves.toEqual(expect.any(String));
        await expect(create({ computerAgent: undefined, instructions: "\u{66F4}".repeat(11_000) })).resolves.toEqual(expect.any(String));
    });
});

describe("a task of before, and a form of before", () => {
    /** With the version it had before a task could name a computer. */
    const BEFORE = {
        cronExpression: "0 9 * * *",
        dependsOn: [],
        instructions: "Sum up what is new",
        maxRepairRounds: 2,
        model: "openai/gpt-4.1-mini",
        successCriteria: "Three points",
        timezone: "Europe/Berlin",
        timezoneMode: "fixed",
        title: "Read the news",
    };

    it("keeps its version, so an edit that is open goes through", async () => {
        const taskId = await create({ computerAgent: undefined });
        const task = await taskOf(taskId);

        await expect(taskRevision(BEFORE as never)).resolves.toBe("3216d8f48caac761372af632d8894978ba5d7b7fafbf0c7f27f734c85980cac2");
        await expect(taskRevision({ ...BEFORE, computerAgent: chosen() } as never)).resolves.not.toBe(await taskRevision(BEFORE as never));
        expect(task).not.toHaveProperty("computerAgent");
        await expect(board(taskId)).resolves.toMatchObject({ computerAgent: null, computerRun: null });
    });

    it("does not take a task from its computer by leaving the field out", async () => {
        const taskId = await create();

        // The switch is off today: the words of the task can be changed all the same.
        await reportOn({ unattended: [] });
        await own().mutation(tasks.updateTask as never, { ...FIELDS, taskId, title: "Weekly update" } as never);
        await expect(taskOf(taskId)).resolves.toMatchObject({ computerAgent: { deviceName: "Laptop" }, title: "Weekly update" });

        await own().mutation(tasks.updateTask as never, { ...FIELDS, computerAgent: null, taskId } as never);
        await expect(taskOf(taskId)).resolves.not.toHaveProperty("computerAgent");
    });
});

describe("a run that goes to its computer", () => {
    it("is a new chat in a worktree of its own, signed as nobody's typing, with the time it has to leave", async () => {
        const { ids, taskId } = await started();
        const [opened] = await callsOf("acp_start");
        const [sent] = await callsOf("acp_send");
        const until = Date.now() + 15 * MINUTE;

        expect(envelopeOf(opened!)).toMatchObject({
            input: { ...PLACE, worktree: { only: true } },
            origin: { kind: "unattended", leaveBy: until, name: "Nightly update", source: "manual", startsChat: true, switchId: SWITCH_ID },
            v: 2,
        });
        expect(envelopeOf(sent!)).toMatchObject({ origin: { kind: "unattended", leaveBy: until, source: "manual", startsChat: false }, v: 2 });
        expect(envelopeOf(sent!).input.text).toContain("Update the packages");
        await expect(rows("threads")).resolves.toMatchObject([{ _id: ids.threadId, runner: "host", title: "Nightly update" }]);
        await expect(rows("messages", { threadId: ids.threadId })).resolves.toMatchObject([
            { message: { content: [{ providerOptions: { neore: { origin: { kind: "unattended", name: "Nightly update" } } } }] } },
        ]);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { state: "running", threadId: ids.threadId }, lastRunThreadId: ids.threadId });
    });

    it("takes away what was said of a run of ours that did not go where the task sent it", async () => {
        const taskId = await create();

        await patch("tasks", taskId, { lastRunNotice: { at: 1, reason: "thread_busy" } });
        await runNow(taskId);
        await deliver(taskId, "manual");
        await expect(board(taskId)).resolves.toMatchObject({ lastRunNotice: null });
    });

    it("goes once, though the job is delivered twice", async () => {
        const { round, taskId } = await started();

        await deliver(taskId, "manual");
        await internally(startComputerRound, { cycle: round.cycle, origin: "manual", taskId });
        await expect(rows("threads")).resolves.toHaveLength(1);
    });

    it("says of what started it what it is", async () => {
        const sourceOf = async (origin: string): Promise<unknown> => {
            await clear("deviceCalls");

            const taskId = await create();

            await runNow(taskId);
            await deliver(taskId, origin);

            const [call] = await callsOf("acp_start");

            await clear("persistentStreams");

            return envelopeOf(call!).origin.source;
        };

        await expect(sourceOf("schedule")).resolves.toBe("schedule");
        await expect(sourceOf("retry")).resolves.toBe("manual");
        await expect(sourceOf("dependency")).resolves.toBe("dependency");
    });

    it("goes nowhere when the task is cancelled before it is sent", async () => {
        const taskId = await create();

        await runNow(taskId);

        const { activeCycle: cycle } = await taskOf(taskId);

        await own().mutation(tasks.cancelTask as never, { taskId } as never);
        await internally(startComputerRound, { cycle, origin: "manual", taskId });

        await expect(rows("threads")).resolves.toHaveLength(0);
        await expect(rows("taskRuns")).resolves.toHaveLength(0);
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "todo" });
    });

    it("shares a computer with four more at the same minute: three run, two wait and run after, and each is charged once it runs", async () => {
        const all = await Promise.all(["A", "B", "C", "D", "E"].map(async (title) => await create({ cronExpression: "0 9 * * *", title })));
        /** A minute later: the computer took what waited for it, and is still there. */
        const later = async (): Promise<string[]> => {
            await callsTaken();
            vi.setSystemTime(Date.now() + MINUTE);
            await patch("devices", state.deviceId, { lastSeenAt: Date.now() });

            return await look();
        };
        const look = async (): Promise<string[]> => {
            const queued = await rows("tasks", { status: "queued" });

            for (const { _id } of queued) {
                await deliver(_id as string);
            }

            const now = await rows("tasks");

            return all.map((taskId) => now.find(({ _id }) => _id === taskId)?.status as string);
        };

        for (const taskId of all) {
            await comesDue(taskId);
        }

        // One start fills what the computer may have waiting, until it took it.
        await expect(look()).resolves.toEqual(["running", "queued", "queued", "queued", "queued"]);

        for (const isAtWork of [2, 3, 3]) {
            const now = await later();

            expect(now.filter((status) => status === "running")).toHaveLength(isAtWork);
        }

        await expect(rows("taskRuns")).resolves.toHaveLength(3);
        await expect(board(all[4]!)).resolves.toMatchObject({ attemptCount: 0, computerRun: { reason: "computer_busy", state: "waiting_for_computer" } });
        await ends(await atWork(all[0]!), {});
        await ends(await atWork(all[1]!), {});
        await later();
        await expect(later()).resolves.toEqual(["done", "done", "running", "running", "running"]);
        await expect(rows("taskRuns", { status: "skipped" })).resolves.toHaveLength(0);
        await expect(rows("taskRuns")).resolves.toHaveLength(5);
        await expect(notices()).resolves.toHaveLength(2);
    });

    it.each([
        ["busy", "computer_busy"],
        ["offline", "computer_offline"],
        ["rate_limited", "computer_busy"],
    ] as const)("waits when the start itself says no more than not now (%s), and costs nothing", async (refusal, reason) => {
        const taskId = await create();

        await runNow(taskId);

        const { activeCycle: cycle } = await taskOf(taskId);

        await internally(refuseComputerRound, { code: HOST_START_CODES[refusal], cycle, error: "Not now.", origin: "manual", taskId });
        await expect(board(taskId)).resolves.toMatchObject({ attemptCount: 0, computerRun: { reason, state: "waiting_for_computer" }, status: "queued" });
        await expect(rows("taskRuns")).resolves.toHaveLength(0);
    });

    it("ends as failed with the words of a start that is refused, and leaves no chat", async () => {
        const taskId = await create();

        // Within what a save takes, and longer than one message to an agent may be.
        await patch("tasks", taskId, { title: "x".repeat(120_000) });
        await runNow(taskId);
        await deliver(taskId, "manual");

        await expect(rows("threads")).resolves.toHaveLength(0);
        await expect(taskOf(taskId)).resolves.toMatchObject({ attemptCount: 0, lastError: expect.stringContaining("too long"), status: "failed" });
        await expect(history(taskId)).resolves.toMatchObject([
            { computer: { deviceName: "Laptop" }, error: expect.stringContaining("too long"), status: "error" },
        ]);
    });

    it("stays as it is when the answer to its start is lost, or its end is told as our own runs' is", async () => {
        const { round, taskId } = await started();
        const { activeCycle: cycle } = await taskOf(taskId);

        await internally(refuseComputerRound, { cycle, error: "The connection was lost.", origin: "manual", taskId });
        await internally(completeRound, { outcome: { error: "The connection was lost.", kind: "error" }, runId: round._id });

        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "running" });
        await expect(rows("taskRuns", { taskId })).resolves.toMatchObject([{ status: "running" }]);
    });

    it("is held by a pause at every delivery, also one that comes again, and goes when the pause ends", async () => {
        const taskId = await create();

        await runNow(taskId);

        const { activeCycle: cycle } = await taskOf(taskId);

        // The claim was answered, and the start did not come through before the pause.
        await internally(claimRound, { cycle, origin: "manual", round: 0, taskId });
        await pauses();
        await internally(startComputerRound, { cycle, origin: "manual", taskId });
        await deliver(taskId, "manual");
        await expect(rows("threads")).resolves.toHaveLength(0);
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "queued" });

        jobsQueueMessages.length = 0;
        await endsPause();
        expect(jobsQueueMessages.filter(({ body }) => JSON.stringify(body).includes("runTaskRound"))).toHaveLength(1);
        await deliver(taskId, "manual");
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "running" });
    });

    it("is not handed out any more once its switch went off, or its round is over", async () => {
        const taken = async (tool: string): Promise<Row> => {
            const [call] = await callsOf(tool);

            await own().mutation(devices.claimDeviceCall as never, { callId: call!._id, claimId: "c1", deviceId: state.deviceId } as never);

            const [now] = await rows("deviceCalls", { _id: call!._id });

            return now as Row;
        };

        const off = await started();

        await own().mutation(devices.switchOffUnattended as never, { ...chosen() } as never);
        await expect(taken("acp_start")).resolves.toMatchObject({ error: "unattended_off", status: "failed" });
        // Left out, as a slot whose switch was off before.
        await expect(history(off.taskId)).resolves.toMatchObject([{ skipped: { reason: "computer_switch_off" }, status: "skipped" }]);

        await clear("deviceCalls");
        await reportOn({ unattended: [{ ...PLACE, switchId: "ef".repeat(16) }] });

        const over = await started();

        await patch("tasks", over.taskId, { activeCycle: "another" });
        await expect(taken("acp_start")).resolves.toMatchObject({ error: "unattended_called_off", status: "failed" });
    });

    it("stays switched off by the web until the computer's window turns the switch on anew", async () => {
        const isOn = async (): Promise<unknown> => {
            const [device] = (await own().query(devices.listDevices as never, {} as never)) as Row[];

            // The list says what a start would: one rule for both.
            expect(device!.acpOffers[0].unattendedRefusal).toBe(device!.acpOffers[0].unattended ? undefined : "switch_off");

            return device!.acpOffers[0].unattended;
        };

        await expect(isOn()).resolves.toBe(true);
        await own().mutation(devices.switchOffUnattended as never, { ...chosen() } as never);
        await expect(isOn()).resolves.toBe(false);
        // A report without the pair, and the same switch-on again.
        await reportOn({ unattended: [] });
        await reportOn();
        await expect(isOn()).resolves.toBe(false);
        await reportOn({ unattended: [{ ...PLACE, switchId: "ef".repeat(16) }] });
        await expect(isOn()).resolves.toBe(true);

        // Nobody else's computer.
        const stranger = signedIn(state.harness, await insertUser());

        await expect(stranger.mutation(devices.switchOffUnattended as never, { ...chosen() } as never)).rejects.toThrow("Device not found");
    });

    it("needs the organization's leave when it is claimed", async () => {
        const taskId = await create();

        await patch("tasks", taskId, { organizationId: "org1" });
        organization.allows = false;
        await runNow(taskId);
        await deliver(taskId, "manual");

        await expect(taskOf(taskId)).resolves.toMatchObject({ lastError: expect.stringContaining("tool policy"), status: "failed" });
        await expect(rows("threads")).resolves.toHaveLength(0);
    });
});

describe("how a run ends", () => {
    it("is finished and not checked: the counts are in the notice and the history, and no name of a file", async () => {
        const { ids, taskId } = await started();

        await ends(ids, { run: { changed: 4, placesLeft: 5, runLater: 1 } });

        await expect(taskOf(taskId)).resolves.toMatchObject({ resultSummary: "All packages are new.", status: "done" });
        await expect(history(taskId)).resolves.toMatchObject([
            {
                computer: { agentLabel: "Claude Code", counts: { changed: 4, placesLeft: 5, runLater: 1 }, deviceName: "Laptop", folderLabel: "neore" },
                finalAnswer: "All packages are new.",
                status: "finished",
                threadId: ids.threadId,
                verdict: null,
            },
        ]);
        await expect(notices()).resolves.toMatchObject([
            {
                body: "Finished. Changed 4 files by your rule. 1 of them can run by itself later, for example a script or a setting. Look at the changes in the chat before you build or run anything there. You can commit them or open a pull request there too.",
                link: `/chat/${ids.threadId as string}`,
                outcome: "success",
            },
        ]);
        // Nobody was asked to check the answer.
        expect(jobsQueueMessages.filter(({ body }: any) => JSON.stringify(body).includes("runTaskRound"))).toHaveLength(1);
    });

    it.each([
        [3, undefined],
        [2, "room for 2 more runs"],
        [1, "room for 1 more run"],
        [0, "no room for another run"],
    ])("says how much room is left from the eighth on (%i left)", async (placesLeft, room) => {
        const { ids } = await started();

        await ends(ids, { run: { changed: 1, placesLeft, placesTaken: 10 - placesLeft, runLater: 0 } });

        const [notice] = await notices();

        expect((notice?.body as string).split("there too.", 2)[1]).toBe(room === undefined ? "" : ` The folder has ${room}. ${CLEAN_UP}`);
    });

    it.each([
        ["was stopped", "unattended_unanswered", "todo"],
        ["failed", undefined, "failed"],
    ])("says what a run had changed until it %s", async (_what, stop, status) => {
        const { ids, taskId } = await started();

        await ends(ids, { reason: "failed", run: { changed: 2, placesLeft: 5, placesTaken: 5, runLater: 0 }, ...(stop && { stop }) });
        await expect(taskOf(taskId)).resolves.toMatchObject({ lastError: expect.not.stringContaining("Changed 2 files"), status });
        await expect(notices()).resolves.toMatchObject([{ body: expect.stringContaining(" Changed 2 files by your rule. Look at the changes") }]);
        await expect(history(taskId)).resolves.toMatchObject([{ computer: { counts: { changed: 2 } } }]);
    });

    it("stays unchecked when the task goes to the chat agent afterwards", async () => {
        const { ids, taskId } = await started();

        await ends(ids, {});
        await patch("tasks", taskId, { computerAgent: null });
        await expect(board(taskId)).resolves.toMatchObject({ computerAgent: null, lastEnd: { by: "computer", how: "done" }, status: "done" });
    });

    it("starts the tasks that waited for it", async () => {
        const { ids, taskId } = await started();
        const next = await create({ computerAgent: undefined, dependsOn: [taskId] });

        await patch("tasks", next, { status: "blocked" });
        await ends(ids, {});
        await expect(taskOf(next)).resolves.toMatchObject({ status: "queued" });
    });

    describe("and tasks wait for one another", () => {
        /** A task of ours and one for the computer behind it. */
        const chain = async (): Promise<{ first: string; next: string }> => {
            const first = await create({ computerAgent: undefined, cronExpression: "0 9 * * *" });
            const next = await create({ dependsOn: [first] });

            await patch("tasks", next, { status: "blocked" });

            return { first, next };
        };
        /** Our own run of a task passes its check. */
        const passes = async (taskId: string): Promise<void> => {
            const { activeCycle: cycle, userId } = await taskOf(taskId);
            const runId = await run(
                async (ctx) => await ctx.db.insert("taskRuns", { cycle, origin: "manual", round: 0, startedAt: Date.now(), status: "running", taskId, userId }),
            );

            await patch("tasks", taskId, { status: "running" });
            await internally(completeRound, { outcome: { finalAnswer: "Done.", kind: "verified", verdict: { pass: true, reasons: [] } }, runId });
        };
        const runBy = async (taskId: string, by: "extension" | "impersonating" | "own"): Promise<void> => {
            const caller = by === "own" ? own() : await signedInNotOwn(state.harness, state.ownerId, by);

            await caller.mutation(tasks.runTask as never, { taskId } as never);
        };

        it.each<[string, (taskId: string) => Promise<void>, string]>([
            ["the schedule", comesDue, "queued"],
            ["the person", async (taskId) => await runBy(taskId, "own"), "queued"],
            ["their extension", async (taskId) => await runBy(taskId, "extension"), "todo"],
            ["an admin acting as them", async (taskId) => await runBy(taskId, "impersonating"), "todo"],
        ])("the one on the computer, begun by %s", async (_who, begins, status) => {
            const { first, next } = await chain();

            await begins(first);
            await passes(first);

            await expect(taskOf(first)).resolves.toMatchObject({ status: "done" });
            await expect(taskOf(next)).resolves.toMatchObject({ status });

            const told = await notices();

            expect(told.some(({ body }) => (body as string | undefined)?.includes("Start it yourself") === true)).toBe(status === "todo");
        });

        it("keeps who began it over one of ours in between", async () => {
            const { first, next } = await chain();
            const last = await create({ dependsOn: [next] });

            await patch("tasks", next, { computerAgent: null });
            await patch("tasks", last, { status: "blocked" });
            await runBy(first, "extension");
            await passes(first);
            await expect(taskOf(next)).resolves.toMatchObject({ status: "queued" });
            await passes(next);
            await expect(taskOf(last)).resolves.toMatchObject({ status: "todo" });
        });

        it.each([
            ["own", "queued"],
            ["extension", "todo"],
        ] as const)("asks the same at the end of a pause (%s)", async (by, status) => {
            const { first, next } = await chain();

            await runBy(first, by);
            await pauses();
            await passes(first);
            await expect(taskOf(next)).resolves.toMatchObject({ status: "blocked" });
            await endsPause();
            await expect(taskOf(next)).resolves.toMatchObject({ status });
        });
    });

    describe("and a task for the computer waited for one that another sign-in put out of the way", () => {
        /** A task for the computer that waits for another one, and what is told of it. */
        const waiting = async (): Promise<{ before: string; next: string }> => {
            const before = await create({ computerAgent: undefined });
            const next = await create({ dependsOn: [before] });

            await patch("tasks", next, { status: "blocked" });
            await patch("tasks", before, { status: "needs_review" });

            return { before, next };
        };
        const acts = [
            ["approved", tasks.reviewTask, { decision: "approve" }],
            ["deleted", tasks.deleteTask, {}],
        ] as const;

        it.each(acts)("(%s): it waits for the person, who is told", async (_what, procedure, more) => {
            const { before, next } = await waiting();
            const caller = await signedInNotOwn(state.harness, state.ownerId, "extension");

            jobsQueueMessages.length = 0;
            await caller.mutation(procedure as never, { ...more, taskId: before } as never);

            await expect(taskOf(next)).resolves.toMatchObject({ status: "todo" });
            await expect(taskOf(next)).resolves.not.toHaveProperty("activeCycle");
            await expect(notices()).resolves.toMatchObject([{ body: expect.stringContaining("Start it yourself"), title: "Nightly update" }]);
            expect(jobsQueueMessages).toHaveLength(0);
        });

        it.each(acts)("(%s) and it was the person themselves: it starts", async (_what, procedure, more) => {
            const { before, next } = await waiting();

            await own().mutation(procedure as never, { ...more, taskId: before } as never);
            await expect(taskOf(next)).resolves.toMatchObject({ cycleOrigin: "dependency", status: "queued" });
        });
    });

    it("waits for the person until a time, told as an answer at that computer alone, and is stopped then", async () => {
        const { ids, taskId } = await started();

        await post(ids, [
            { kind: "turn_start", text: "x" },
            {
                command: "pnpm up",
                kind: "permission_request",
                options: [{ kind: "allow_once", name: "Allow", optionId: "y" }],
                requestId: "q1",
                tool: "Bash",
            },
        ]);

        const until = Date.now() + 30 * MINUTE;

        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { answerIn: "window", state: "waiting_for_person", threadId: ids.threadId, until } });
        await internally(raiseHostPermissionAlert, { pauseSeq: 1, requestId: "q1", streamId: ids.streamId });

        const [alert] = await notices();

        expect(alert).toMatchObject({ body: expect.stringContaining("only in the Neore window on Laptop"), type: "tool_approval" });
        expect(alert!.body).not.toContain("pnpm up");
        // No Approve and no Deny on the phone: its text says where the answer is given.
        await expect(run(async (ctx) => await hostPermissionPushNames(ctx, { ...ids, userId: state.ownerId } as never))).resolves.toEqual({ generic: true });

        await post(
            ids,
            [
                { kind: "permission_resolved", outcome: "cancelled", requestId: "q1" },
                { error: "/Users/ann: stopped", kind: "turn_end", reason: "failed", stop: "unattended_unanswered" },
            ],
            2,
        );
        // Told with its reason, and no failure of the task.
        await expect(board(taskId)).resolves.toMatchObject({
            lastEnd: { by: "computer", how: "stopped" },
            lastError: expect.stringContaining("nobody answered for 30 minutes"),
            status: "todo",
        });
        await expect(taskOf(taskId)).resolves.toMatchObject({ stuckCheckAt: expect.any(Number) });
        await expect(notices()).resolves.toContainEqual(
            expect.objectContaining({ body: expect.stringContaining("nobody answered"), outcome: "stopped", type: "task" }),
        );
        await expect(history(taskId)).resolves.toMatchObject([{ error: expect.not.stringContaining("ann"), status: "cancelled" }]);
        // The chat can go on.
        await expect(typed(ids.threadId as string)).resolves.toMatchObject({ outcome: "sent" });
    });

    it("is stopped without a word by the person's Stop, in the chat or on the task", async () => {
        const inChat = await started();

        await run(async (ctx) => await stopHostTurn(ctx, (await ctx.db.get("persistentStreams", inChat.ids.streamId)) as never, Date.now()));
        await expect(taskOf(inChat.taskId)).resolves.toMatchObject({ status: "todo", stuckCheckAt: expect.any(Number) });
        await expect(history(inChat.taskId)).resolves.toMatchObject([{ status: "cancelled" }]);

        const onTask = await started();

        await own().mutation(tasks.cancelTask as never, { taskId: onTask.taskId } as never);
        await expect(rows("persistentStreams", { _id: onTask.ids.streamId })).resolves.toMatchObject([{ hostEndReason: "stopped" }]);
        await expect(history(onTask.taskId)).resolves.toMatchObject([{ status: "cancelled" }]);
        await expect(taskOf(onTask.taskId)).resolves.toMatchObject({ status: "todo", stuckCheckAt: expect.any(Number) });
        await expect(notices()).resolves.toHaveLength(0);
    });

    it("stops with the task when it is deleted, and the chat stays", async () => {
        const { ids, taskId } = await started();

        await own().mutation(tasks.deleteTask as never, { taskId } as never);
        await expect(rows("persistentStreams", { _id: ids.streamId })).resolves.toMatchObject([{ hostEndReason: "stopped" }]);
        await expect(rows("taskRuns")).resolves.toHaveLength(0);
        await expect(rows("threads")).resolves.toHaveLength(1);
    });

    it("stops with its chat when that is deleted, and the task is free again", async () => {
        const { ids, taskId } = await started();

        await post(ids, [{ kind: "turn_start", text: "x" }]);
        await run(async (ctx) => {
            await endHostThread(ctx, await ctx.db.get("threads", ids.threadId), Date.now());
        });

        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "todo" });
        await expect(taskOf(taskId)).resolves.not.toHaveProperty("activeCycle");
        await expect(history(taskId)).resolves.toMatchObject([{ status: "cancelled" }]);
        await expect(runNow(taskId)).resolves.toBeDefined();
    });

    it("pauses the schedule at the third in a row that only the person can cure, and at none that passes", async () => {
        const failing = async (event: Row): Promise<string> => {
            const taskId = await create({ cronExpression: "0 9 * * *" });

            for (let nth = 0; nth < 3; nth += 1) {
                await comesDue(taskId);
                await deliver(taskId);

                const { lastRunThreadId } = await taskOf(taskId);
                const { hostSessionId } = await newestSession(lastRunThreadId as string);

                await internally(applyHostEvents, { deviceId: state.deviceId, events: [event], firstSeq: 0, sessionId: hostSessionId, turnId: "" } as never);
                await clear("deviceCalls");
            }

            return taskId;
        };
        const signedOut = await failing({ code: "agent_signed_out", kind: "start_failed" });

        await expect(board(signedOut)).resolves.toMatchObject({ nextRunAt: null, schedulePausedReason: expect.stringContaining("signed out") });

        const passing = await failing({ kind: "worktree_failed", reason: "git could not make the worktree" });

        await expect(board(passing)).resolves.toMatchObject({ nextRunAt: expect.any(Number), schedulePausedReason: null });
    });

    it("says why the agent did not start, by the computer's fixed words", async () => {
        const { ids, taskId } = await started();
        const session = await newestSession(ids.threadId as string);
        const tell = async (event: Row): Promise<unknown> =>
            await internally(applyHostEvents, {
                deviceId: state.deviceId,
                events: [event],
                firstSeq: 0,
                sessionId: session.hostSessionId,
                turnId: "",
            } as never);

        await tell({ code: "agent_signed_out", kind: "start_failed" });
        await expect(taskOf(taskId)).resolves.toMatchObject({ lastError: expect.stringContaining("signed out on the computer"), status: "failed" });

        const full = await started();
        const { hostSessionId } = await newestSession(full.ids.threadId as string);
        const reason = "this folder already has as many worktrees as this app keeps";

        await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events: [{ kind: "worktree_failed", reason }],
            firstSeq: 0,
            sessionId: hostSessionId,
            turnId: "",
        } as never);
        // Full by then, though the computer had said there was room: a slot that is skipped, and no failure.
        await expect(history(full.taskId)).resolves.toMatchObject([{ skipped: { reason: "computer_no_room" }, status: "skipped" }]);
    });

    it("goes on when its computer was only asleep, and its end corrects what was told", async () => {
        const { ids, taskId } = await started();

        await post(ids, [{ kind: "turn_start", text: "x" }]);
        await run(async (ctx) => await expireHostStream(ctx, (await ctx.db.get("persistentStreams", ids.streamId)) as never, Date.now()));
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "failed" });

        await post(ids, [{ kind: "text", text: "Back." }], 1);
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "running" });
        await post(ids, [{ kind: "turn_end", reason: "finished" }], 2);
        await expect(taskOf(taskId)).resolves.toMatchObject({ resultSummary: "Back.", status: "done" });
        await expect(history(taskId)).resolves.toMatchObject([{ error: null, status: "finished" }]);

        const told = await notices();

        expect(told.map(({ outcome }) => outcome as string)).toEqual(["failure", "success"]);
    });

    it.each<[string, (taskId: string) => Promise<unknown>]>([
        ["runs again", async (taskId) => await runNow(taskId)],
        ["is gone", async (taskId) => await own().mutation(tasks.deleteTask as never, { taskId } as never)],
    ])("stays given up when its computer comes back and its task %s, and the computer hears that it is over", async (_what, moves) => {
        const { ids, taskId } = await started();
        const session = await newestSession(ids.threadId as string);

        await post(ids, [{ kind: "turn_start", text: "x" }]);
        await run(async (ctx) => await expireHostStream(ctx, (await ctx.db.get("persistentStreams", ids.streamId)) as never, Date.now()));
        await moves(taskId);

        const [stream] = await rows("persistentStreams", { _id: ids.streamId });
        const answer = await internally(applyHostEvents, {
            deviceId: state.deviceId,
            events: [{ kind: "text", text: "Back." }],
            firstSeq: 1,
            sessionId: session.hostSessionId,
            threadId: ids.threadId,
            turnId: stream!.hostTurnId,
        } as never);

        expect(answer).toMatchObject({ ended: true });
        await expect(rows("persistentStreams", { _id: ids.streamId })).resolves.toMatchObject([{ hostEndReason: "timeout", status: "timeout" }]);
        // The stop that was sent when it was given up is not taken back.
        await expect(callsOf("acp_cancel")).resolves.toMatchObject([{ status: "pending" }]);
    });

    it("corrects what was told after each time its computer slept", async () => {
        const { ids } = await started();
        const sleeps = async (): Promise<void> => {
            await run(async (ctx) => await expireHostStream(ctx, (await ctx.db.get("persistentStreams", ids.streamId)) as never, Date.now()));
            vi.setSystemTime(Date.now() + MINUTE);
        };

        await post(ids, [{ kind: "turn_start", text: "x" }]);
        await sleeps();
        await post(ids, [{ kind: "text", text: "Back." }], 1);
        await sleeps();
        await post(ids, [{ kind: "text", text: "And again." }], 2);
        await post(ids, [{ kind: "turn_end", reason: "finished" }], 3);

        const told = await notices();

        expect(told.toSorted((a, b) => a._creationTime - b._creationTime).map(({ outcome }) => outcome as string)).toEqual(["failure", "failure", "success"]);
    });

    it("waits until the first of its requests runs out, and says no later time when that one is answered", async () => {
        const { ids, taskId } = await started();
        const asks = (requestId: string): Row => {
            return { command: "pnpm up", kind: "permission_request", options: [{ kind: "allow_once", name: "Allow", optionId: "y" }], requestId, tool: "Bash" };
        };
        const first = Date.now() + ANSWER_MINUTES * MINUTE;

        await post(ids, [{ kind: "turn_start", text: "x" }, asks("q1")]);
        vi.setSystemTime(Date.now() + 5 * MINUTE);
        await post(ids, [asks("q2")], 2);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { state: "waiting_for_person", until: first } });

        await post(ids, [{ kind: "permission_resolved", outcome: "allowed", requestId: "q1" }], 3);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { state: "waiting_for_person", until: first } });
        await post(ids, [{ kind: "permission_resolved", outcome: "allowed", requestId: "q2" }], 4);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { state: "running" } });

        // Nothing was open any more: the next one begins a time of its own.
        await post(ids, [asks("q3")], 5);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { until: first + 5 * MINUTE } });
    });

    it("says that a question of its own can be answered in the chat, unless a request waits too", async () => {
        const { ids, taskId } = await started();
        const fields = [{ id: "f0", kind: "text", label: "Branch", required: true }];

        await post(ids, [
            { kind: "turn_start", text: "x" },
            { fields, kind: "question_request", message: "Which branch?", requestId: "q1" },
        ]);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { answerIn: "chat", state: "waiting_for_person" } });

        await post(
            ids,
            [
                {
                    command: "pnpm up",
                    kind: "permission_request",
                    options: [{ kind: "allow_once", name: "Allow", optionId: "y" }],
                    requestId: "q1",
                    tool: "Bash",
                },
            ],
            2,
        );
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { answerIn: "window" } });
    });

    it("is told of a request with the place it can be allowed at, and of a question with the places it can be answered at", () => {
        const end = `The run is stopped when nobody answers within ${String(ANSWER_MINUTES)} minutes.`;

        expect(runWaitsText("Laptop", false)).toBe(`Started without you. You can allow it only in the Neore window on Laptop. ${end}`);
        expect(runWaitsText("Laptop", true)).toBe(
            `Started without you. The agent has a question. Answer it in the chat, or in the Neore window on Laptop. ${end}`,
        );
    });

    it("is not taken for dead while its agent works for hours", async () => {
        const { ids, taskId } = await started();

        await post(ids, [{ kind: "turn_start", text: "x" }]);
        vi.setSystemTime(Date.now() + 2 * HOUR);
        await internally(checkDueTasks, {});
        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "running", updatedAt: Date.now() });
    });

    it("is no run an API key may read", async () => {
        const { ids } = await started();

        await expect(run(async (ctx) => await ctx.runQuery(readKeyRun, { ...ids, userId: state.ownerId }))).resolves.toBeNull();
    });
});

describe("a slot the computer cannot use", () => {
    const DAILY = { cronExpression: "0 9 * * *" };

    it("waits a quarter of an hour for a computer that is off, once for each look, and is skipped then", async () => {
        const taskId = await create(DAILY);

        await patch("devices", state.deviceId, { lastSeenAt: 1 });
        await comesDue(taskId);

        const until = Date.now() + 15 * MINUTE;

        jobsQueueMessages.length = 0;
        await deliver(taskId);
        // The same look, delivered twice, begins no second row of looks.
        await deliver(taskId);
        expect(jobsQueueMessages).toHaveLength(1);
        await expect(board(taskId)).resolves.toMatchObject({
            computerRun: { reason: "computer_offline", state: "waiting_for_computer", until },
            status: "queued",
        });

        for (let minute = 1; minute < 15; minute += 1) {
            vi.setSystemTime(Date.now() + MINUTE);
            await deliver(taskId);
            await internally(checkDueTasks, {});
        }

        await expect(taskOf(taskId)).resolves.toMatchObject({ status: "queued" });
        vi.setSystemTime(until);
        await deliver(taskId);
        await expect(taskOf(taskId)).resolves.toMatchObject({ lastSkipReason: "computer_offline", nextRunAt: expect.any(Number), status: "todo" });
        await expect(rows("threads")).resolves.toHaveLength(0);
        // Nothing ran, so nothing failed.
        await expect(notices()).resolves.toMatchObject([{ outcome: "skipped" }]);
    });

    it("is taken when the computer comes back within that time", async () => {
        const taskId = await create(DAILY);

        await patch("devices", state.deviceId, { lastSeenAt: 1 });
        await comesDue(taskId);
        await deliver(taskId);
        vi.setSystemTime(Date.now() + 5 * MINUTE);
        await patch("devices", state.deviceId, { lastSeenAt: Date.now() });
        await deliver(taskId);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { state: "running" }, status: "running" });
    });

    it("is one line in the history and one notice for a weekend, and the schedule goes on", async () => {
        const taskId = await create({ cronExpression: "0 * * * *" });

        await patch("devices", state.deviceId, { lastSeenAt: 1 });

        for (let hour = 0; hour < 48; hour += 1) {
            await comesDue(taskId);
            await deliver(taskId);
            vi.setSystemTime(Date.now() + 15 * MINUTE);
            await deliver(taskId);
            vi.setSystemTime(Date.now() + 45 * MINUTE);
        }

        await expect(history(taskId)).resolves.toMatchObject([{ skipped: { count: 48, reason: "computer_offline" }, status: "skipped" }]);
        await expect(notices()).resolves.toHaveLength(1);
        await expect(board(taskId)).resolves.toMatchObject({ schedulePausedReason: null });

        // A run in between ends the row: what comes after it is told again.
        await reportOn();
        await patch("devices", state.deviceId, { lastSeenAt: Date.now() });
        await comesDue(taskId);
        await deliver(taskId);

        const [newest] = await rows("taskRuns", { status: "running", taskId });

        await ends({ streamId: newest!.computer.streamId, threadId: newest!.threadId }, {});
        await patch("devices", state.deviceId, { lastSeenAt: 1 });
        vi.setSystemTime(Date.now() + HOUR);
        await comesDue(taskId);
        await deliver(taskId);
        vi.setSystemTime(Date.now() + 15 * MINUTE);
        await deliver(taskId);
        await expect(history(taskId)).resolves.toMatchObject([{ status: "skipped" }, { status: "finished" }, { status: "skipped" }]);
    });

    it("is told of each time for a run the person asks for, in a row of its own that the schedule's go on over", async () => {
        const taskId = await create({ cronExpression: "0 * * * *" });
        const slot = async (): Promise<void> => {
            await comesDue(taskId);
            await deliver(taskId);
            vi.setSystemTime(Date.now() + HOUR);
        };

        await reportOn({}, 0);
        await slot();

        for (const nth of [2, 3]) {
            await runNow(taskId);
            await deliver(taskId, "manual");
            vi.setSystemTime(Date.now() + MINUTE);
            await expect(notices()).resolves.toHaveLength(nth);
        }

        await patch("tasks", taskId, { status: "todo" });
        await slot();
        await expect(notices()).resolves.toHaveLength(3);
        await expect(history(taskId)).resolves.toMatchObject([{ skipped: { count: 1 } }, { skipped: { count: 1 } }, { skipped: { count: 2 } }]);
    });

    it("pauses the schedule at the third in a row for a switch that is off, and at once for a computer that is gone", async () => {
        const taskId = await create(DAILY);

        await reportOn({ unattended: [] });

        for (const isPaused of [false, false, true]) {
            await comesDue(taskId);
            await deliver(taskId);
            await expect(board(taskId)).resolves.toMatchObject({ schedulePausedReason: isPaused ? expect.any(String) : null });
        }

        await expect(board(taskId)).resolves.toMatchObject({ nextRunAt: null, schedulePausedReason: expect.stringContaining("switched off") });
        // The first of them, and the pause, which only they can end.
        const told = await notices();

        expect(told.toSorted((a, b) => a._creationTime - b._creationTime)).toMatchObject([
            { outcome: "skipped" },
            { outcome: "skipped", waitsForPerson: true },
        ]);

        const other = await create({ ...DAILY, computerAgent: undefined });

        const { computerAgent } = await taskOf(taskId);

        await patch("tasks", other, { computerAgent });
        await own().mutation(devices.revokeDevice as never, { deviceId: state.deviceId } as never);
        await comesDue(other);
        await deliver(other);
        await expect(board(other)).resolves.toMatchObject({ schedulePausedReason: expect.stringContaining("removed from your account") });
    });

    it("is skipped where the folder has no place, with what to do", async () => {
        const taskId = await create(DAILY);

        await reportOn({}, 0);
        await comesDue(taskId);
        await deliver(taskId);
        await expect(history(taskId)).resolves.toMatchObject([{ skipped: { count: 1, reason: "computer_no_room" } }]);
        await expect(notices()).resolves.toMatchObject([{ body: expect.stringContaining(CLEAN_UP) }]);
    });

    it("waits while three runs are at work there, and is skipped for a full day before a chat is made", async () => {
        const { round } = await started();

        for (const isLast of [false, false, true]) {
            await callsTaken();

            if (!isLast) {
                await started();
            }
        }

        const taskId = await create(DAILY);

        await comesDue(taskId);
        await deliver(taskId);
        await expect(board(taskId)).resolves.toMatchObject({ computerRun: { reason: "computer_busy", state: "waiting_for_computer" } });

        // Turns of runs that are over. Whatever starts runs is counted: here it is no task.
        const [turn] = await rows("persistentStreams", { _id: round.computer.streamId });
        const { _creationTime, _id, ...fields } = turn!;

        await run(async (ctx) => {
            for (let nth = 3; nth < MAX_RUNS_A_DAY; nth += 1) {
                await ctx.db.insert("persistentStreams", {
                    ...fields,
                    hostOrigin: { ...fields.hostOrigin, id: `run-${String(nth)}` },
                    hostState: "ended",
                    hostTurnId: `turn-${String(nth)}`,
                    status: "done",
                });
            }
        });
        vi.setSystemTime(Date.now() + MINUTE);
        await deliver(taskId);
        await expect(taskOf(taskId)).resolves.toMatchObject({ lastSkipReason: "computer_day_full", status: "todo" });
        await expect(rows("threads")).resolves.toHaveLength(3);
    });

    it("becomes a skipped row when the computer itself leaves the run out", async () => {
        const { ids, taskId } = await started();
        const [call] = await callsOf("acp_start");

        await run(
            async (ctx) =>
                await onAcpCallEnded(
                    { ...ctx, now: Date.now() } as never,
                    { ...call, claimedAt: 1, status: "claimed" } as never,
                    { error: "unattended_day_full", signed: true, status: "failed" } as never,
                    Date.now(),
                ),
        );
        await expect(history(taskId)).resolves.toMatchObject([{ skipped: { reason: "computer_day_full" }, status: "skipped", threadId: ids.threadId }]);
    });

    it("has failed for a run the person started: nothing would start it again", async () => {
        const taskId = await create();

        await reportOn({ unattended: [] });
        await runNow(taskId);
        await deliver(taskId, "manual");
        await expect(taskOf(taskId)).resolves.toMatchObject({ lastError: expect.stringContaining("switched off"), status: "failed" });
    });
});

describe("the export", () => {
    it("holds the names and the numbers, and no id of the computer's", async () => {
        const { ids, taskId } = await started();

        await ends(ids, { run: { changed: 1, placesLeft: 9, runLater: 0 } });

        const { tasks: all } = (await run(async (ctx) => await ctx.runQuery(collectTasksForExport, { userId: state.ownerId }))) as { tasks: Row[] };
        const exported = all.find(({ _id }) => _id === taskId) as Row;

        expect(exported.computerAgent).toEqual({ agent: "Claude Code", computer: "Laptop", folder: "neore" });
        expect(exported.runs).toMatchObject([
            { computer: { agent: "Claude Code", computer: "Laptop", counts: { changed: 1, placesLeft: 9, runLater: 0 }, folder: "neore" }, status: "finished" },
        ]);
        expect(JSON.stringify(exported)).not.toContain(state.deviceId);
    });
});

describe("a run of Codex, which reads files without asking", () => {
    const codex = { agentKey: "codex", folderId: "f1" };
    /** The computer with Codex beside the other agent, both approved for runs. */
    const withCodex = async (fields: Row = {}): Promise<void> =>
        await reportOn({
            acpOffers: [...OFFERS, CODEX].map((offer) => {
                return { ...offer, worktrees: true, worktreesLeft: 10 };
            }),
            unattended: [
                { ...PLACE, switchId: SWITCH_ID },
                { ...codex, switchId: SWITCH_ID },
            ],
            ...fields,
        });
    const ofCodex = () => {
        return { computerAgent: { ...codex, deviceId: state.deviceId } };
    };

    it("is not set up for an app that does not say it starts Codex with web search off, which another agent does not need", async () => {
        await withCodex();

        await expect(create(ofCodex())).rejects.toThrow("too old");
        await expect(create()).resolves.toEqual(expect.any(String));

        await withCodex({ codexSearchOff: true });
        await expect(create(ofCodex())).resolves.toEqual(expect.any(String));
    });

    it("is left out once the app stops saying so", async () => {
        await withCodex({ codexSearchOff: true });

        const taskId = await create(ofCodex());

        await withCodex();
        await runNow(taskId);
        await deliver(taskId, "manual");

        await expect(callsOf("acp_start")).resolves.toHaveLength(0);
        await expect(history(taskId)).resolves.toMatchObject([{ skipped: { reason: "computer_outdated" }, status: "skipped" }]);
    });

    it("is not handed to such an app, also where its calls wait already or are claimed once more", async () => {
        const claimed = async (claimId: string): Promise<Row> => {
            const [call] = await callsOf("acp_start");

            await own().mutation(devices.claimDeviceCall as never, { callId: call!._id, claimId, deviceId: state.deviceId } as never);

            const [now] = await rows("deviceCalls", { _id: call!._id });

            return now as Row;
        };

        await withCodex({ codexSearchOff: true });

        const taskId = await create(ofCodex());

        await runNow(taskId);
        await deliver(taskId, "manual");
        await expect(claimed("c1")).resolves.toMatchObject({ status: "claimed" });

        // The lease lapsed, and the computer came back as the app from before.
        const [call] = await callsOf("acp_start");

        await patch("deviceCalls", call!._id as string, { claimedAt: Date.now() - MINUTE, status: "pending" });
        await withCodex();
        await expect(claimed("c2")).resolves.toMatchObject({ error: "unattended_outdated", status: "failed" });
    });

    it("is not gone on with on such an app either, also by a message that waits for the computer already", async () => {
        const CONTINUE = { own: true, text: "Continue where you left off." };

        await withCodex({ codexSearchOff: true });

        const taskId = await create(ofCodex());

        await runNow(taskId);
        await deliver(taskId, "manual");

        const [round] = await rows("taskRuns", { taskId });
        const threadId = round!.threadId as string;

        await ends({ streamId: round!.computer.streamId, threadId }, {});
        await clear("deviceCalls");
        await withCodex();
        await expect(typed(threadId, CONTINUE)).resolves.toMatchObject({ outcome: "outdated" });
        await expect(callsOf("acp_send")).resolves.toHaveLength(0);

        await withCodex({ codexSearchOff: true });
        await expect(typed(threadId, CONTINUE)).resolves.toMatchObject({ outcome: "sent" });

        const [call] = await callsOf("acp_send");
        const claim = async (claimId: string): Promise<unknown> =>
            await own().mutation(devices.claimDeviceCall as never, { callId: call!._id, claimId, deviceId: state.deviceId } as never);

        await expect(claim("c1")).resolves.toMatchObject({ claimed: true });
        // The same window asks again, now the app from before.
        await withCodex();
        await expect(claim("c1")).resolves.toMatchObject({ claimed: false });
        await expect(rows("deviceCalls", { _id: call!._id })).resolves.toMatchObject([{ error: OUTDATED_NOTICE, status: "failed" }]);

        // And one the app never claimed before it went back.
        await settle();
        await withCodex({ codexSearchOff: true });
        await expect(typed(threadId, CONTINUE)).resolves.toMatchObject({ outcome: "sent" });
        await withCodex();

        const [queued] = await callsOf("acp_send");

        await own().mutation(devices.claimDeviceCall as never, { callId: queued!._id, claimId: "c2", deviceId: state.deviceId } as never);
        await expect(rows("deviceCalls", { _id: queued!._id })).resolves.toMatchObject([{ error: OUTDATED_NOTICE, status: "failed" }]);
    });
});
