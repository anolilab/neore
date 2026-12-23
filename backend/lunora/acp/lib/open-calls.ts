import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { ACP_CLAIM_WINDOW_MS } from "../../devices/lib/constants";
import { countOpenCalls } from "../../devices/lib/state";
import { isDryRun } from "./restore-result";

/**
 * Whether a call of one of these kinds for this thread is still on its way on this computer: queued, claimed or running. A pending call past its claim
 * window, or any call past its deadline, can no longer finish, so it does not count.
 */
export const hasOpenThreadCall = async (
    ctx: Pick<MutationCtx, "db">,
    deviceId: Id<"devices">,
    threadId: Id<"threads">,
    toolNames: ReadonlyArray<string>,
    now: number,
    counts: (call: Doc<"deviceCalls">) => boolean = () => true,
): Promise<boolean> => {
    const isOpen = (call: Doc<"deviceCalls">): boolean =>
        toolNames.includes(call.toolName) &&
        counts(call) &&
        call.threadId === threadId &&
        !(call.status === "pending" && call.claimedAt === undefined && now - call.createdAt > ACP_CLAIM_WINDOW_MS) &&
        now < call.deadline;

    return (await countOpenCalls(ctx, deviceId, isOpen, 1)) > 0;
};

/**
 * Whether files of this thread's folder are being committed or restored: a turn would edit what the commit stages or the restore replaces, a commit would
 * stage what a restore is about to replace, and a restore would replace what a commit is staging. One scan answers both.
 */
export const hasOpenFileWork = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> =>
    await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_commit", "acp_restore"], now);

/** Whether a restore that changes files is still on its way for this thread: a dry run only asks what one would change. */
export const hasOpenRestoreApply = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> =>
    await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_restore"], now, (call) => !isDryRun(call.input));
