/**
 * The coding-agent commands the BACKEND creates (acp-agent-host.md §4.1): `acp_start`, `acp_send`,
 * `acp_cancel`, `acp_permission_answer`, `acp_set_config` and `acp_clone`. `createDeviceCall` is for device tools: it refuses anything the
 * manifest does not list. These calls are signed like any other (the desktop's Rust core verifies them), but have
 * their own open-call budget and claim window (`lib/constants.ts`), a claim that is a lease, and a prompt that is
 * cleared once the call ends (`acp/lib/calls.ts`).
 *
 * Unlike the others, a cancel is not held back for an offline device: it waits for the claim window and then
 * expires like any unclaimed call, and a host that comes back within it stops the turn.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { ORIGINS, type TurnOrigin } from "../../acp/lib/origin";
import { HOST_CONTEXT_MAX_BYTES } from "../../acp/lib/constants";
import { storedOrigin } from "../../acp/lib/stored-origin";
import { decryptKey } from "../../lib/encryption";
import {
    ACP_CLAIM_WINDOW_MS,
    DEVICE_CALL_DEADLINE_MS,
    MAX_ACP_SEND_INPUT_BYTES,
    MAX_DEVICE_INPUT_BYTES,
    MAX_OPEN_ACP_AUTH_CALLS_PER_DEVICE,
    MAX_OPEN_ACP_CALLS_PER_DEVICE,
    MAX_OPEN_ACP_CANCELS_PER_DEVICE,
    MAX_OPEN_ACP_CLONES_PER_DEVICE,
    MAX_OPEN_ACP_COMMITS_PER_DEVICE,
    MAX_OPEN_ACP_HANDOFFS_PER_DEVICE,
    MAX_OPEN_ACP_MOVES_PER_DEVICE,
    MAX_OPEN_ACP_RESTORES_PER_DEVICE,
    MAX_OPEN_ACP_RETIRES_PER_DEVICE,
    MAX_OPEN_ACP_SET_CONFIGS_PER_DEVICE,
    MAX_OPEN_ACP_USAGE_READS_PER_DEVICE,
    MAX_OPEN_ACP_USAGE_STOPS_PER_DEVICE,
    USAGE_CALL_DEADLINE_MS,
} from "./constants";
import { signDevicePayload, utf8Length } from "./signing";
import {
    canTakeCommit,
    countOpenCalls,
    isAcpAuthTool,
    isAcpTool,
    isAcpUsageTool,
    isAuthCapable,
    isBlockUndoCapable,
    isCheckpointCapable,
    isContextCapable,
    isDeviceOnline,
    isDeviceOutdated,
    isHandoffCapable,
    isLongRunningAcpCall,
    isMoveCapable,
    isRetireCapable,
    isSteerCapable,
    isUsageCapable,
} from "./state";
import type { DeviceTaintSource } from "./taint";
import { mergeTaint } from "./taint";

export type AcpCallKind =
    | "acp_answer"
    | "acp_auth_start"
    | "acp_auth_status"
    | "acp_auth_step"
    | "acp_cancel"
    | "acp_clone"
    | "acp_commit"
    | "acp_handoff"
    | "acp_move"
    | "acp_permission_answer"
    | "acp_restore"
    | "acp_retire"
    | "acp_send"
    | "acp_set_config"
    | "acp_start"
    | "acp_usage_read"
    | "acp_usage_stop";

/** What a call's input may hold: text, a flag, a list of ids, or one object of text and flags (a start's `worktree`, whose `handoff` is one more and whose `startBranches` are a list of them; a steer's `report`). */
type CallInputValue =
    | ReadonlyArray<number>
    | ReadonlyArray<string>
    | ReadonlyArray<{ id: string; value: boolean | number | ReadonlyArray<number> | string }>
    | boolean
    | number
    | Readonly<Record<string, Readonly<Record<string, string>> | ReadonlyArray<Readonly<Record<string, string>>> | boolean | string | undefined>>
    | string;

export type AcpCallResult = { callId: string } | { error: "busy" | "context_unsupported" | "ineligible" | "input_too_large" | "offline" | "outdated" };

/** Slack past a window, so the check that enforces it runs after the window rather than a tick before. */
const CHECK_SLACK_MS = 1000;

/** How many open calls of this kind's budget the device may hold: Stop, an option change and a clone have budgets of their own. */
const openBudgetOf = (kind: AcpCallKind): number => {
    switch (kind) {
        case "acp_auth_start":
        case "acp_auth_status":
        case "acp_auth_step": {
            return MAX_OPEN_ACP_AUTH_CALLS_PER_DEVICE;
        }
        case "acp_cancel": {
            return MAX_OPEN_ACP_CANCELS_PER_DEVICE;
        }
        case "acp_clone": {
            return MAX_OPEN_ACP_CLONES_PER_DEVICE;
        }
        case "acp_commit": {
            return MAX_OPEN_ACP_COMMITS_PER_DEVICE;
        }
        case "acp_handoff": {
            return MAX_OPEN_ACP_HANDOFFS_PER_DEVICE;
        }
        case "acp_move": {
            return MAX_OPEN_ACP_MOVES_PER_DEVICE;
        }
        case "acp_restore": {
            return MAX_OPEN_ACP_RESTORES_PER_DEVICE;
        }
        case "acp_retire": {
            return MAX_OPEN_ACP_RETIRES_PER_DEVICE;
        }
        case "acp_set_config": {
            return MAX_OPEN_ACP_SET_CONFIGS_PER_DEVICE;
        }
        case "acp_usage_read": {
            return MAX_OPEN_ACP_USAGE_READS_PER_DEVICE;
        }
        case "acp_usage_stop": {
            return MAX_OPEN_ACP_USAGE_STOPS_PER_DEVICE;
        }
        default: {
            return MAX_OPEN_ACP_CALLS_PER_DEVICE;
        }
    }
};

/**
 * A character the computer refuses in guidance: a control character other than tab, line feed and carriage return
 * (`send_context` in `acp_call.rs`), or an unpaired surrogate, which the JSON the computer reads cannot carry. With the `u` flag a
 * valid pair is one code point, so `\p{Cs}` matches only an unpaired half.
 */
const REFUSED_CHARACTER = /(?![\t\n\r])[\p{Cc}\p{Cs}]/u;

/** Whether the computer would refuse `text` as guidance for its content: the composer checks its own output with the call's own rule before it signs. */
export const hasRefusedCharacter = (text: string): boolean => REFUSED_CHARACTER.test(text);

/**
 * Why a call's input is refused before anything is written, if it is. A send that names a `context` goes only to a computer
 * that takes one ({@link isContextCapable}): an older build would accept it and drop the key silently, and a computer whose
 * owner switched sharing off must never be handed the text, whatever its size. The context is held to its own cap and the rest of
 * the input to the base cap, so the host never gets a part it refuses; the whole stays under {@link MAX_ACP_SEND_INPUT_BYTES}
 * (escaping and the keys count). A context the computer would refuse for its content (a control character other than tab, line feed
 * and carriage return, an unpaired surrogate) is `context_unsupported` too.
 * Every other call keeps {@link MAX_DEVICE_INPUT_BYTES}.
 */
const inputRefusal = (
    kind: AcpCallKind,
    input: Record<string, CallInputValue>,
    json: string,
    device: Doc<"devices">,
): "context_unsupported" | "input_too_large" | undefined => {
    if (kind !== "acp_send" || !Object.hasOwn(input, "context")) {
        return utf8Length(json) > MAX_DEVICE_INPUT_BYTES ? "input_too_large" : undefined;
    }

    if (!isContextCapable(device)) {
        return "context_unsupported";
    }

    const { context, ...rest } = input;

    if (
        typeof context !== "string" ||
        utf8Length(context) > HOST_CONTEXT_MAX_BYTES ||
        utf8Length(JSON.stringify(rest)) > MAX_DEVICE_INPUT_BYTES ||
        utf8Length(json) > MAX_ACP_SEND_INPUT_BYTES
    ) {
        return "input_too_large";
    }

    // A context the computer would refuse for its content fails the whole turn there, the person's prompt with it: never signed.
    return hasRefusedCharacter(context) ? "context_unsupported" : undefined;
};

/**
 * Whether the device can hold `calls` more of this kind, by the budget {@link createAcpCall} answers `busy` from: for a caller that must
 * know before it spends anything on them.
 *
 * A pending call past its claim window can no longer be claimed (it expires on its own): it must not block a cancel. A clone whose lease
 * lapsed is the exception: it is claimed again, and its first window may still answer, so it keeps the computer's one clone.
 * Stop, an option change and a clone have budgets of their own, so three answers waiting to be delivered cannot swallow any of them.
 * A clone, a commit and a restore answer when their work ends, long after the claim window: claimed once, they keep their slot until their deadline.
 */
export const hasOpenCallRoom = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, kind: AcpCallKind, now: number, calls = 1): Promise<boolean> => {
    const limit = openBudgetOf(kind);
    const budgetOf = (name: string): string => {
        if (isAcpAuthTool(name)) {
            return "auth";
        }

        return isAcpUsageTool(name) ||
            ["acp_cancel", "acp_clone", "acp_commit", "acp_handoff", "acp_move", "acp_restore", "acp_retire", "acp_set_config"].includes(name)
            ? name
            : "other";
    };
    const open = await countOpenCalls(
        ctx,
        deviceId,
        (call) =>
            isAcpTool(call.toolName) &&
            !(
                call.status === "pending" &&
                (!isLongRunningAcpCall(call.toolName) || call.claimedAt === undefined) &&
                now - call.createdAt > ACP_CLAIM_WINDOW_MS
            ) &&
            // A clone back in the queue past its deadline can no longer be claimed or answered: only the expiry check is left to run.
            !(isLongRunningAcpCall(call.toolName) && call.status === "pending" && now >= call.deadline) &&
            // Nobody waits for one of these past its deadline either, whoever has claimed it.
            !(isAcpUsageTool(call.toolName) && now >= call.deadline) &&
            budgetOf(call.toolName) === budgetOf(kind),
        limit,
    );

    return open + calls <= limit;
};

/**
 * What a call is, and for the two that somebody else than the person can make its origin or a plain `undefined`: signed into the call, in an envelope of its own
 * version, so neither the page nor an older app can take it for the person's. Said by every caller, since one that forgot it would send it as the person's.
 */
type KindOfCall =
    | { kind: "acp_send" | "acp_start"; origin: TurnOrigin | undefined }
    | { kind: Exclude<AcpCallKind, "acp_send" | "acp_start">; origin?: undefined };

export const createAcpCall = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    args: KindOfCall & {
        deviceId: Id<"devices">;
        input: Record<string, CallInputValue>;
        /** Untrusted content the call's text carries (`lib/taint.ts`); signed into the envelope. Absent = the user's own words. */
        taintedBy?: ReadonlyArray<DeviceTaintSource>;
        /** Every call names a thread but those of a computer's own screens (`devices/auth.ts`, `devices/usage.ts`): they belong to no chat. */
        threadId?: Id<"threads">;
        userId: string;
        /** Signs no chat title: the computer writes the envelope to its audit log, and a call that needs no title never lets a locked chat's out. */
        withoutTitle?: boolean;
    },
    now: number,
): Promise<AcpCallResult> => {
    const { deviceId, kind, origin, threadId, userId } = args;

    // No other call may be made without the chat it belongs to.
    if (threadId === undefined && !isAcpAuthTool(kind) && !isAcpUsageTool(kind)) {
        return { error: "ineligible" };
    }

    const taintedBy = mergeTaint(args.taintedBy);
    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });

    if (!device?.encryptedSecret) {
        return { error: "ineligible" };
    }

    // A computer too old for this backend gets the notice instead of a command it would fail; Stop is not held back by it.
    if (kind !== "acp_cancel" && isDeviceOutdated(device)) {
        return { error: "outdated" };
    }

    // An older build never signs a result for a call it does not know: a commit goes only to one that does (a manifest with no protocol does not): it is told as an update notice, like a computer too old for any call.
    // A commit that names a worktree goes only to a build that reads the key: an older one would drop it and commit in the shared folder.
    if (kind === "acp_commit" && !canTakeCommit(device, args.input)) {
        return { error: "outdated" };
    }

    // A restore goes only to a desktop that answers it: an older build never signs a result for an unknown `acp_*` call, so it would run to its deadline.
    if (kind === "acp_restore" && !isCheckpointCapable(device)) {
        return { error: "outdated" };
    }

    // One block goes only to a desktop that compares the file itself before it writes.
    if (kind === "acp_restore" && Object.hasOwn(args.input, "block") && !isBlockUndoCapable(device)) {
        return { error: "outdated" };
    }

    // A move goes only to a desktop that answers it, for the same reason as a restore.
    if (kind === "acp_move" && !isMoveCapable(device)) {
        return { error: "outdated" };
    }

    // The same for a handoff's plan, capture and delete.
    if (kind === "acp_handoff" && !isHandoffCapable(device)) {
        return { error: "outdated" };
    }

    // The same for a retire, which an older build could not judge by the run either.
    if (kind === "acp_retire" && !isRetireCapable(device)) {
        return { error: "outdated" };
    }

    const switchId = origin === undefined ? undefined : ORIGINS[origin.kind].switchOf(device, origin);

    if (origin !== undefined && !ORIGINS[origin.kind].isCapable(device)) {
        return { error: "outdated" };
    }

    // The caller judged the switch in this transaction and worded it (`acp/key-chats.ts`): no call is signed without one, whoever forgot to.
    if (origin !== undefined && switchId === undefined) {
        return { error: "ineligible" };
    }

    // Words added to a running turn go only to a desktop that reads the key: an older build drops it and would run them as a second prompt behind the turn.
    if (kind === "acp_send" && Object.hasOwn(args.input, "steer") && !isSteerCapable(device)) {
        return { error: "outdated" };
    }

    // A sign-in call goes only to a desktop that answers it: an older build never signs a result for an unknown `acp_*` call, so it would run to its deadline.
    if (isAcpAuthTool(kind) && !isAuthCapable(device)) {
        return { error: "outdated" };
    }

    // The same for what a Diagnostics page asks.
    if (isAcpUsageTool(kind) && !isUsageCapable(device)) {
        return { error: "outdated" };
    }

    // A cancel is the one command that may wait for a host that is not answering right now.
    if (kind !== "acp_cancel" && !isDeviceOnline(device, now)) {
        return { error: "offline" };
    }

    const input = JSON.stringify(args.input);

    const refusal = inputRefusal(kind, args.input, input, device);

    if (refusal) {
        return { error: refusal };
    }

    if (!(await hasOpenCallRoom(ctx, deviceId, kind, now))) {
        return { error: "busy" };
    }

    const thread = threadId === undefined ? null : await ctx.db.threads.findFirst({ where: { _id: threadId } });
    const deadline = now + (isAcpUsageTool(kind) ? USAGE_CALL_DEADLINE_MS : DEVICE_CALL_DEADLINE_MS);
    // lunora-advisor-exempt owner_field_from_args_not_auth -- a helper, not a procedure: the call is written only for a device `userId` owns (the read above), so the row's owner is the device's
    const callId = await ctx.db.insert("deviceCalls", {
        createdAt: now,
        deadline,
        deviceId,
        deviceName: device.name,
        envelope: "",
        input,
        // Which manifest the consent was read from, by the computer's own value: compared with the same field later, never with our clock.
        ...(kind === "acp_send" &&
            Object.hasOwn(args.input, "context") &&
            device.manifestIssuedAt !== undefined && { manifestIssuedAt: device.manifestIssuedAt }),
        ...(origin !== undefined && { origin: storedOrigin(origin) }),
        signature: "",
        status: "pending",
        // The words of a steer are answered for by what the computer reports (`acp/ingest.ts`): the call says it is one.
        ...(kind === "acp_send" && Object.hasOwn(args.input, "steer") && { steerOutcome: "sent" as const }),
        taintedBy,
        ...(threadId !== undefined && { threadId }),
        toolName: kind,
        userId,
    });
    const envelope = JSON.stringify({
        callId,
        deviceId,
        expiresAt: deadline,
        input: args.input,
        issuedAt: now,
        kind: "call",
        nonce: crypto.randomUUID(),
        ...(origin !== undefined && {
            origin: {
                kind: origin.kind,
                name: origin.name,
                startsChat: origin.startsChat === true,
                switchId,
                ...(origin.run && { leaveBy: origin.run.leaveBy, source: origin.source }),
            },
        }),
        taintedBy,
        threadId,
        threadTitle: args.withoutTitle === true ? "" : (thread?.title ?? "").slice(0, 200),
        tool: kind,
        v: origin === undefined ? 1 : 2,
    });
    const secret = await decryptKey(device.encryptedSecret, "device-secrets");

    await ctx.db.patch("deviceCalls", callId, { envelope, signature: await signDevicePayload(secret, "call", envelope) });
    // A call nobody claims is expired and its turn ended when the window closes (`acp/calls.ts`).
    await ctx.scheduler.runAfter(ACP_CLAIM_WINDOW_MS + CHECK_SLACK_MS, internal.acp.calls.checkAcpCall, { callId });

    return { callId: callId as string };
};

export type AcpCancelResult = { callId: string } | { error: "busy" | "ineligible" };

export const createAcpCancelCall = async (
    ctx: Pick<MutationCtx, "db" | "scheduler">,
    args: {
        deviceId: Id<"devices">;
        hostSessionId: string;
        keepQueue?: boolean;
        threadId: Id<"threads">;
        turnId: string;
        userId: string;
        withoutTitle?: boolean;
    },
    now: number,
): Promise<AcpCancelResult> => {
    const result = await createAcpCall(
        ctx,
        {
            deviceId: args.deviceId,
            // `keepQueue` rides inside the signed envelope: only a worker run's stop sets it, so the prompts the person
            // typed in the desktop window are still dropped by every other Stop.
            input: { sessionId: args.hostSessionId, turnId: args.turnId, ...(args.keepQueue === true && { keepQueue: true }) },
            kind: "acp_cancel",
            threadId: args.threadId,
            userId: args.userId,
            ...(args.withoutTitle === true && { withoutTitle: true }),
        },
        now,
    );

    // A cancel never waits on the host being online and its input is two ids: neither can refuse it.
    return "error" in result ? { error: result.error === "busy" ? "busy" : "ineligible" } : result;
};
