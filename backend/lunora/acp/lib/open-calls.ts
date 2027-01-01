import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { ACP_CLAIM_WINDOW_MS } from "../../devices/lib/constants";
import { countOpenCalls } from "../../devices/lib/state";
import { isCapture } from "./handoff-result";
import { isMovePlan } from "./move-result";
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
 * Whether files of this thread's folder are being committed, restored, moved or removed with it: a turn would edit what the commit stages, the restore replaces or the move
 * copies, a commit would stage what a restore is about to replace, and a restore would replace what a commit is staging. One scan answers all. A move's plan
 * only reads, so it is no file work (an apply is, and so is a move call whose input cannot be read); of a handoff only the capture is.
 */
export const hasOpenFileWork = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> =>
    await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_commit", "acp_handoff", "acp_move", "acp_restore", "acp_retire"], now, (call) => {
        switch (call.toolName) {
            case "acp_handoff": {
                return isCapture(call.input);
            }
            case "acp_move": {
                return !isMovePlan(call.input);
            }
            default: {
                return true;
            }
        }
    });

/** Whether a restore that changes files is still on its way for this thread: a dry run only asks what one would change. */
export const hasOpenRestoreApply = async (ctx: Pick<MutationCtx, "db">, deviceId: Id<"devices">, threadId: Id<"threads">, now: number): Promise<boolean> =>
    await hasOpenThreadCall(ctx, deviceId, threadId, ["acp_restore"], now, (call) => !isDryRun(call.input));
