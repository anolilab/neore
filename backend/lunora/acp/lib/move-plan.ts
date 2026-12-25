import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchDeviceCall } from "../../devices/lib/call-writes";

/** Blanks a plan's output (a move's or a handoff's): the list of paths it carried is gone. Any other call, or one that has none, is left as it is. */
export const clearMovePlanOutput = async (ctx: Pick<MutationCtx, "db">, callId: Id<"deviceCalls">): Promise<void> => {
    const call = await ctx.db.deviceCalls.findFirst({ where: { _id: callId } });

    if ((call?.toolName === "acp_handoff" || call?.toolName === "acp_move") && call.output !== undefined && call.output !== "") {
        await patchDeviceCall(ctx, call._id, { output: "" });
    }
};

/**
 * The plans these sessions still hold are blanked now: a computer was removed, or a chat is gone for good. A session holds only its latest dry run
 * (`movePlanCallId`), so this is every list of paths a move could have left.
 */
export const clearMovePlansOf = async (ctx: Pick<MutationCtx, "db">, sessions: ReadonlyArray<Pick<Doc<"acpSessions">, "movePlanCallId">>): Promise<void> => {
    for (const session of sessions) {
        if (session.movePlanCallId !== undefined) {
            await clearMovePlanOutput(ctx, session.movePlanCallId);
        }
    }
};
