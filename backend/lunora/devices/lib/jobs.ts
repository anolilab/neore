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
import { decryptKey } from "../../lib/encryption";
import { DEVICE_CALL_DEADLINE_MS } from "./constants";
import { signDevicePayload } from "./signing";

/** The job tool a computer that runs background commands advertises. Its presence is that capability. */
export const SHELL_JOB_STOP_TOOL = "shell_job_stop";
export const SHELL_JOB_OUTPUT_TOOL = "shell_job_output";

/** The longest a job lives (`LIFETIME` in `jobs.rs`): past it, no row offers a stop. */
export const SHELL_JOB_LIFETIME_MS = 30 * 60_000;

/** A job's call was created at most its lifetime plus one call deadline ago. */
const JOB_CALL_WINDOW_MS = SHELL_JOB_LIFETIME_MS + DEVICE_CALL_DEADLINE_MS;
const PAGE = 100;

type JobCtx = Pick<MutationCtx, "db">;

/** Writes one call and signs it with the device's secret. Every check on whether it may be made is the caller's. */
export const insertSignedCall = async (
    ctx: JobCtx,
    args: {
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
    const { device, input, now, taintedBy, threadId, threadTitle, toolCallId, toolName } = args;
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

/** The chat's calls that can still concern a running job, newest first. */
const recentCalls = async (ctx: JobCtx, threadId: Id<"threads">, now: number): Promise<Doc<"deviceCalls">[]> => {
    const calls: Doc<"deviceCalls">[] = [];
    let cursor: string | undefined;

    do {
        const page = await ctx.db.deviceCalls.findMany({
            cursor,
            limit: PAGE,
            orderBy: [{ createdAt: "desc" }],
            where: { createdAt: { gte: now - JOB_CALL_WINDOW_MS }, threadId },
        });

        calls.push(...page.page);
        cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
    } while (cursor !== undefined);

    return calls;
};

const isOpen = (call: Doc<"deviceCalls">): boolean => call.status === "pending" || call.status === "claimed";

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
    const calls = await recentCalls(ctx, threadId, now);
    const running = calls.filter((call) => (call.toolName === "shell_run" && isOpen(call)) || (call.jobId !== undefined && (call.jobExpiresAt ?? 0) > now));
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

/** What a verified result says about a job: one left running, or one that no longer runs. */
export const recordJobResult = async (
    ctx: JobCtx,
    call: Doc<"deviceCalls">,
    result: { job?: unknown; status: "completed" | "denied" | "failed" },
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

    if ((call.toolName !== SHELL_JOB_STOP_TOOL && call.toolName !== SHELL_JOB_OUTPUT_TOOL) || call.threadId === undefined || job?.running === true) {
        return;
    }

    const input = JSON.parse(call.input) as { all?: unknown; jobId?: unknown };
    const stoppedAll = call.toolName === SHELL_JOB_STOP_TOOL && input.all === true && result.status === "completed";
    const calls = await recentCalls(ctx, call.threadId, now);

    for (const other of calls) {
        // A read or stop that failed for this id found no such job: it is gone too.
        if ((other.jobExpiresAt ?? 0) > 0 && other.deviceId === call.deviceId && (stoppedAll || other.jobId === (id ?? input.jobId))) {
            await clearJob(ctx, other);
        }
    }
};
