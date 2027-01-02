/**
 * Background commands of `shell_run` (`packages/device-core/src/jobs.rs`). The computer owns them; this side remembers
 * which call left one running (`deviceCalls.jobId`), shows it in the chat, and signs the stop: of one job for the
 * person, of every one of a chat's when the person stops a run.
 *
 * A stop is a device call like any other, relayed by the desktop's page and run without a question. It does not count
 * against the open-call budget: a stop must go out however many calls are waiting.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { setInputNeeded } from "../../agent/table-writes";
import { decryptKey } from "../../lib/encryption";
import { isThreadLocked } from "../../lib/thread-lock";
import {
    DEVICE_CALL_DEADLINE_MS,
    NO_SUCH_JOB_ERROR,
    SHELL_JOB_OUTPUT_TOOL,
    SHELL_JOB_STOP_TOOL,
    WAKE_DEFAULT_MINUTES,
    WAKE_MAX_MINUTES,
    WAKE_REPORT_KEPT_MS,
} from "./constants";
import { isDeviceInScope, resolveThreadProject } from "./scope";
import { signDevicePayload } from "./signing";
import { OPEN_CALL_STATUSES } from "./state";

/** The longest a job lives (`LIFETIME` in `jobs.rs`): past it, no row offers a stop. */
export const SHELL_JOB_LIFETIME_MS = 30 * 60_000;
/** The same for one started as a server (`SERVER_LIFETIME`), while the computer asks about it ({@link serversToKeep}). */
export const SHELL_SERVER_LIFETIME_MS = 12 * 60 * 60_000;

/** Rows one lookup reads. Far above what a chat can have open or running at once. */
const JOB_ROWS = 100;

type JobCtx = Pick<MutationCtx, "db">;

/** Whether the computer can report a command's end: its own `shell_run` says so by taking `wake`. An older app's does not. */
export const offersWake = (device: Pick<Doc<"devices">, "manifest">): boolean =>
    device.manifest?.some(
        (tool) => tool.name === "shell_run" && (tool.inputSchema as { properties?: Record<string, unknown> }).properties?.wake !== undefined,
    ) === true;

/** What a `shell_run` call was asked: the one reading of its input, each field as the model gave it. */
export const inputOf = (input: string): { background?: unknown; command?: unknown; wake?: unknown; wakeMinutes?: unknown } =>
    (JSON.parse(input) as Record<string, unknown> | null) ?? {};

export const asksWake = (input: string): boolean => inputOf(input).wake === true;

const wakeLifetimeMs = (input: string): number => {
    const { wakeMinutes } = inputOf(input);
    const minutes = typeof wakeMinutes === "number" ? wakeMinutes : WAKE_DEFAULT_MINUTES;

    return Math.min(WAKE_MAX_MINUTES, Math.max(1, minutes)) * 60_000;
};

/** When a wake's report can no longer come: the command started within its call's deadline, ran to its limit, and the computer kept the report. */
export const wakeReportDeadlineMs = (input: string): number => DEVICE_CALL_DEADLINE_MS + wakeLifetimeMs(input) + WAKE_REPORT_KEPT_MS;

/** Writes one call and signs it with the device's secret. Every check on whether it may be made is the caller's. */
export const insertSignedCall = async (
    ctx: JobCtx,
    args: {
        /** The agent whose browser profile the call uses. Unset: the plain assistant. */
        agent?: { id: string; name: string };
        device: Doc<"devices">;
        input: string;
        now: number;
        taintedBy: Doc<"deviceCalls">["taintedBy"];
        threadId: Id<"threads">;
        threadTitle: string;
        toolCallId?: string;
        toolName: string;
        /** The command's end wakes the chat (`wake.ts`): the computer is told this backend takes its report. */
        wake?: boolean;
    },
): Promise<Id<"deviceCalls">> => {
    const { agent, device, input, now, taintedBy, threadId, threadTitle, toolCallId, toolName, wake } = args;
    const deadline = now + DEVICE_CALL_DEADLINE_MS;
    // lunora-advisor-exempt owner_field_from_args_not_auth -- a helper, not a procedure: the row takes the owner of the device row its caller read for that owner, never request input
    const callId = await ctx.db.insert("deviceCalls", {
        createdAt: now,
        deadline,
        deviceId: device._id,
        deviceName: device.name,
        envelope: "",
        input,
        signature: "",
        status: "pending",
        taintedBy,
        threadId,
        toolName,
        userId: device.userId,
        ...(toolCallId !== undefined && { toolCallId }),
        ...(wake === true && { jobWake: true }),
    });
    const envelope = JSON.stringify({
        ...(agent !== undefined && { agentId: agent.id, agentName: agent.name.slice(0, 80) }),
        callId,
        deviceId: device._id,
        expiresAt: deadline,
        input: JSON.parse(input) as unknown,
        issuedAt: now,
        kind: "call",
        nonce: crypto.randomUUID(),
        // This backend can stop background commands, so the computer may leave one running.
        shellJobs: true,
        ...(wake === true && { shellWake: true }),
        taintedBy,
        threadId,
        threadTitle,
        tool: toolName,
        v: 1,
    });
    const secret = await decryptKey(device.encryptedSecret as string, "device-secrets");

    await ctx.db.patch("deviceCalls", callId, { envelope, signature: await signDevicePayload(secret, "call", envelope) });

    return callId;
};

/** The chat's calls whose command may still run in the background at `at`, at most {@link JOB_ROWS}, newest first. One that is said to have ended is at 0. */
const liveJobCalls = async (ctx: JobCtx, threadId: Id<"threads">, at: number): Promise<Doc<"deviceCalls">[]> => {
    const { page } = await ctx.db.deviceCalls.findMany({
        limit: JOB_ROWS,
        orderBy: [{ jobExpiresAt: "desc" }],
        where: { jobExpiresAt: { gt: at }, threadId },
    });

    return page;
};

/** The chat's `shell_run` calls not answered yet: their command may still be running or about to. */
const openRunCalls = async (ctx: JobCtx, threadId: Id<"threads">): Promise<Doc<"deviceCalls">[]> => {
    const pages = await Promise.all(
        OPEN_CALL_STATUSES.map(async (status) => await ctx.db.deviceCalls.findMany({ limit: JOB_ROWS, where: { status, threadId } })),
    );

    return pages.flatMap(({ page }) => page).filter((call) => call.toolName === "shell_run");
};

/** The chat's commands that still owe it a woken turn, those of calls not answered yet included. One asleep past `at` is left out. */
export const wakingCalls = async (ctx: JobCtx, threadId: Id<"threads">, at: number): Promise<Doc<"deviceCalls">[]> => {
    const [open, live] = await Promise.all([openRunCalls(ctx, threadId), liveJobCalls(ctx, threadId, at)]);

    return [...open, ...live].filter((call) => call.jobWake === true);
};

const signStop = async (ctx: JobCtx, device: Doc<"devices">, from: Doc<"deviceCalls">, input: Record<string, unknown>, now: number): Promise<void> => {
    await insertSignedCall(ctx, {
        device,
        input: JSON.stringify(input),
        now,
        taintedBy: [],
        threadId: from.threadId as Id<"threads">,
        threadTitle: "",
        toolName: SHELL_JOB_STOP_TOOL,
    });
};

const stoppableDevice = async (ctx: JobCtx, call: Doc<"deviceCalls">): Promise<Doc<"devices"> | undefined> => {
    const device = await ctx.db.devices.findFirst({ where: { _id: call.deviceId, userId: call.userId } });

    return device?.encryptedSecret !== undefined && device.manifest?.some((tool) => tool.name === SHELL_JOB_STOP_TOOL) ? device : undefined;
};

/** Until when a server that the call started may live; 0 for any other command. `in_background` in `shell_jobs.rs` tells the two apart. */
const serverUntil = (call: Doc<"deviceCalls">): number => {
    // A coding agent's call has its input cleared; a command's never is.
    if (call.toolName !== "shell_run" || call.input === "") {
        return 0;
    }

    return inputOf(call.input).background === true ? call.createdAt + SHELL_SERVER_LIFETIME_MS : 0;
};

/**
 * Written down as well as sent: a computer that sleeps never hears of the stop, and must not be told afterwards that the command may go on
 * ({@link serversToKeep}). The row keeps its button until the computer has answered.
 */
const noteStop = async (ctx: JobCtx, call: Doc<"deviceCalls">, now: number): Promise<void> => {
    // Whoever stops a command wants nothing more of it.
    await ctx.db.patch("deviceCalls", call._id, { jobStopAskedAt: now, ...(call.jobWake === true && { jobWake: false }) });
};

/**
 * The person stopped a run: every computer that may still run a command for this chat is told to stop them all, one
 * whose call is still waiting included (the computer then refuses to start it).
 */
export const stopThreadJobs = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<void> => {
    const open = await openRunCalls(ctx, threadId);
    // Every command that has not been said to have ended, on a computer that sleeps as well.
    const left = await liveJobCalls(ctx, threadId, now - SHELL_SERVER_LIFETIME_MS);

    await Promise.all(
        [...open, ...left].filter((call) => serverUntil(call) > now || call.jobWake === true).map(async (call) => await noteStop(ctx, call, now)),
    );

    const running = [...open, ...left.filter((call) => (call.jobExpiresAt ?? 0) > now)];

    // The person is here and ends it: whatever waited for them does no more.
    await setInputNeeded(ctx.db, threadId, undefined);

    const byDevice = new Map(running.map((call) => [call.deviceId, call]));

    for (const call of byDevice.values()) {
        // Stopping the reply must not fail because one computer could not be told: its commands end on their own.
        try {
            const device = await stoppableDevice(ctx, call);

            if (device) {
                await signStop(ctx, device, call, { all: true }, now);
            }
        } catch (error) {
            console.error("[devices] Failed to stop a computer's background commands:", error);
        }
    }
};

/**
 * The chat is deleted or in the trash: the commands that would wake it are stopped. A computer that cannot be told now ends them by itself soon after it is
 * back, as {@link serversToKeep} no longer names them.
 */
export const stopWakeJobs = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<void> => {
    const calls = await wakingCalls(ctx, threadId, now - SHELL_SERVER_LIFETIME_MS);

    for (const call of calls) {
        await noteStop(ctx, call, now);

        // Deleting a chat must not fail because one computer could not be told.
        try {
            const device = await stoppableDevice(ctx, call);

            if (device) {
                // A call not answered yet names no job: every command of the chat there is stopped.
                await signStop(ctx, device, call, call.jobId === undefined ? { all: true } : { jobId: call.jobId }, now);
            }
        } catch (error) {
            console.error("[devices] Failed to stop a deleted chat's background command:", error);
        }
    }
};

/**
 * The person's stop of one job from its chat row: `asked` when its computer was told, `noted` when it cannot be told now and the command ends by itself soon
 * after the computer is back, `false` when there is nothing to stop.
 */
export const stopJobOfCall = async (ctx: JobCtx, call: Doc<"deviceCalls">, now: number, isOnline: boolean): Promise<"asked" | "noted" | false> => {
    if (call.jobId === undefined || (call.jobExpiresAt ?? 0) <= now || call.threadId === undefined) {
        return false;
    }

    await noteStop(ctx, call, now);

    if (!isOnline) {
        return "noted";
    }

    const device = await stoppableDevice(ctx, call);

    if (!device) {
        return "noted";
    }

    await signStop(ctx, device, call, { jobId: call.jobId }, now);

    return "asked";
};

/** How much of its time a server's row has left when it is given more: not with every question of the computer. */
const EXTEND_BELOW_MS = SHELL_JOB_LIFETIME_MS / 2;

/**
 * Until when the computer may be told to let a command go on: as long as its report can still come when it wakes its chat, else a server's. The limit
 * itself is the computer's to enforce: its timers stop while it sleeps, so a wall-clock limit here would cut a command that has time left.
 */
const keptUntil = (call: Doc<"deviceCalls">): number => (call.jobWake === true ? call.createdAt + wakeReportDeadlineMs(call.input) : serverUntil(call));

/**
 * Which of a computer's servers, and of its commands that wake their chat, may go on between answers: those a call of a chat left running that is still there and not locked, on a computer that may still
 * work for it, not older than a server may be, and that nobody has asked to stop. The computer asks while it runs some; what is not named here ends by itself
 * soon after (`IDLE` in `jobs.rs`). The row of one that goes on is good for another half hour, so a computer that stops asking leaves none that says "still
 * running" for longer than it did before there were any.
 */
export const serversToKeep = async (
    ctx: JobCtx & Pick<QueryCtx, "db">,
    device: Doc<"devices">,
    servers: { id: string; threadId: Id<"threads"> }[],
    now: number,
): Promise<string[]> => {
    if (device.encryptedSecret === undefined) {
        return [];
    }

    const kept = await Promise.all(
        servers.map(async ({ id, threadId }) => {
            const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

            if (!thread || thread.userId !== device.userId || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread)) {
                return undefined;
            }

            const [calls, projectId] = await Promise.all([
                // Also one whose half hour is over: the computer may have slept. No older than a server may be: those rows are never cleared.
                liveJobCalls(ctx, threadId, now - SHELL_SERVER_LIFETIME_MS),
                resolveThreadProject(ctx, thread, device.userId, [device], { primary: true }),
            ]);
            const call = calls.find((candidate) => candidate.deviceId === device._id && candidate.jobId === id);
            const until = call === undefined ? 0 : keptUntil(call);

            if (call === undefined || until <= now || call.jobStopAskedAt !== undefined || !isDeviceInScope(device, projectId)) {
                return undefined;
            }

            if ((call.jobExpiresAt ?? 0) - now < EXTEND_BELOW_MS) {
                await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: Math.min(until, now + SHELL_JOB_LIFETIME_MS) });
            }

            return id;
        }),
    );

    return kept.filter((id) => id !== undefined);
};

/** The command no longer runs, and whoever read or stopped it knows: it wakes nobody. */
const clearJob = async (ctx: JobCtx, call: Doc<"deviceCalls">): Promise<void> => {
    await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: 0, ...(call.jobWake === true && { jobWake: false }) });
};

/**
 * When the last command the chat has running in the background will have ended, or `undefined` when none runs. A waking command the computer said has
 * ended (`jobEndedAt`) is not running, though its row is shown until its report is taken: `jobExpiresAt` is then how long it is shown.
 */
export const runningCommandsEnd = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<number | undefined> => {
    const live = await liveJobCalls(ctx, threadId, now);

    return live.find((call) => call.jobEndedAt === undefined)?.jobExpiresAt;
};

/** What a verified result says about a job: one left running, or one that no longer runs. */
export const recordJobResult = async (
    ctx: JobCtx,
    call: Doc<"deviceCalls">,
    result: { error?: string; job?: unknown; status: "completed" | "denied" | "failed" },
    now: number,
): Promise<void> => {
    const job = result.job as { id?: unknown; running?: unknown } | undefined;
    const id = typeof job?.id === "string" && job.id.length <= 64 ? job.id : undefined;

    if (call.toolName === "shell_run") {
        if (id !== undefined && job?.running === true) {
            const until = call.jobWake === true ? Math.min(now + SHELL_JOB_LIFETIME_MS, keptUntil(call)) : now + SHELL_JOB_LIFETIME_MS;

            await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: until, jobId: id });
        } else if (call.jobWake === true) {
            // It ended within its call, or never ran.
            await ctx.db.patch("deviceCalls", call._id, { jobWake: false });
        }

        return;
    }

    if ((call.toolName !== SHELL_JOB_STOP_TOOL && call.toolName !== SHELL_JOB_OUTPUT_TOOL) || call.threadId === undefined) {
        return;
    }

    const input = JSON.parse(call.input) as { all?: unknown; jobId?: unknown };
    const completed = result.status === "completed";
    const stoppedAll = call.toolName === SHELL_JOB_STOP_TOOL && input.all === true && completed;
    // Any other failure (denied, expired, unpaired) says nothing about the job.
    const ended = (completed && job?.running === false) || result.error === NO_SUCH_JOB_ERROR;

    if (!stoppedAll && !ended) {
        return;
    }

    const live = await liveJobCalls(ctx, call.threadId, now);

    for (const other of live) {
        // A stop of everything leaves a command asked for after it.
        const matches = stoppedAll ? other.createdAt <= call.createdAt : other.jobId === (id ?? input.jobId);

        if (matches && other.deviceId === call.deviceId) {
            await clearJob(ctx, other);
        }
    }

    // The last command ended, so none waits for the person any more (`person-wait.ts`).
    if ((await runningCommandsEnd(ctx, call.threadId as Id<"threads">, now)) === undefined) {
        await setInputNeeded(ctx.db, call.threadId as Id<"threads">, undefined);
    }
};
