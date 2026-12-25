/**
 * Background commands of `shell_run` (`packages/device-core/src/jobs.rs`). The computer owns them; this side remembers
 * which call left one running (`deviceCalls.jobId`), shows it in the chat, and signs the stop: of one job for the
 * person, of every one of a chat's when the person stops a run.
 *
 * A stop is a device call like any other, relayed by the desktop's page and run without a question. It does not count
 * against the open-call budget: a stop must go out however many calls are waiting.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { setInputNeeded } from "../../agent/table-writes";
import { decryptKey } from "../../lib/encryption";
import { DEVICE_CALL_DEADLINE_MS, NO_SUCH_JOB_ERROR, SHELL_JOB_OUTPUT_TOOL, SHELL_JOB_STOP_TOOL } from "./constants";
import { signDevicePayload } from "./signing";
import { OPEN_CALL_STATUSES } from "./state";

/** The longest a job lives (`LIFETIME` in `jobs.rs`): past it, no row offers a stop. */
export const SHELL_JOB_LIFETIME_MS = 30 * 60_000;

/** Rows one lookup reads. Far above what a chat can have open or running at once. */
const JOB_ROWS = 100;

type JobCtx = Pick<MutationCtx, "db">;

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
    },
): Promise<Id<"deviceCalls">> => {
    const { agent, device, input, now, taintedBy, threadId, threadTitle, toolCallId, toolName } = args;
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

/** The chat's calls whose command may still run in the background, at most {@link JOB_ROWS}, newest first. */
const liveJobCalls = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<Doc<"deviceCalls">[]> => {
    const { page } = await ctx.db.deviceCalls.findMany({
        limit: JOB_ROWS,
        orderBy: [{ jobExpiresAt: "desc" }],
        where: { jobExpiresAt: { gt: now }, threadId },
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

/**
 * The person stopped a run: every computer that may still run a command for this chat is told to stop them all, one
 * whose call is still waiting included (the computer then refuses to start it).
 */
export const stopThreadJobs = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<void> => {
    const running = [...(await openRunCalls(ctx, threadId)), ...(await liveJobCalls(ctx, threadId, now))];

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

/** The person's stop of one job from its chat row. `false` when there is nothing to stop or the computer cannot be asked. */
export const stopJobOfCall = async (ctx: JobCtx, call: Doc<"deviceCalls">, now: number): Promise<boolean> => {
    if (call.jobId === undefined || (call.jobExpiresAt ?? 0) <= now || call.threadId === undefined) {
        return false;
    }

    const device = await stoppableDevice(ctx, call);

    if (!device) {
        return false;
    }

    await signStop(ctx, device, call, { jobId: call.jobId }, now);

    return true;
};

const clearJob = async (ctx: JobCtx, call: Doc<"deviceCalls">): Promise<void> => {
    await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: 0 });
};

/** When the last command the chat has running in the background will have ended, or `undefined` when none runs. */
export const runningCommandsEnd = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<number | undefined> => {
    const [last] = await liveJobCalls(ctx, threadId, now);

    return last?.jobExpiresAt;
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
            await ctx.db.patch("deviceCalls", call._id, { jobExpiresAt: now + SHELL_JOB_LIFETIME_MS, jobId: id });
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
