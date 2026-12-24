import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { endLiveHostTurns } from "./finish";
import { dropBranchLinks } from "./fork-fallback";
import { revokeTokensOfDevice } from "./gateway-token";
import { clearMovePlansOf } from "./move-plan";
import { endSessionRow } from "./sessions";

const SESSION_BATCH = 200;

/**
 * A device was removed: its sessions end, and so does every open host stream on them, in the same mutation as
 * the revoke (`devices/functions.ts#revokeDevice`). The stream ends as an error with `hostState: ended` and what
 * the host wrote is saved as a failed reply, so no client keeps a "Working" turn that nothing will finish. The host cannot be told to cancel: its secret is gone.
 */
export const endHostSessionsOfDevice = async (ctx: MutationCtx, deviceId: Id<"devices">, now: number): Promise<void> => {
    let cursor: string | undefined;

    do {
        const { continueCursor, isDone, page: sessions } = await ctx.db.acpSessions.findMany({ cursor, limit: SESSION_BATCH, where: { deviceId } });

        // Any list of paths a move's plan left unread goes with the computer, now and not at the ten-minute mark.
        await clearMovePlansOf(ctx, sessions);

        for (const session of sessions) {
            if (session.status !== "ended") {
                await endSessionRow(ctx, session, now);

                // A fork whose agent never reported is not a branch of its source, as when its start lapses (`calls.ts#endStartingSession`): the
                // computer is gone, so the agent will never hold the source's conversation.
                if (session.awaitingForkResult === true) {
                    await dropBranchLinks(ctx, session.threadId);
                }
            }

            await endLiveHostTurns(ctx, session.threadId, { reason: "revoked" }, now);
        }

        cursor = isDone ? undefined : (continueCursor ?? undefined);
    } while (cursor !== undefined);

    // A token whose session row is already gone (or whose session ended some other way) ends with its computer too.
    await revokeTokensOfDevice(ctx, deviceId, now);
};
