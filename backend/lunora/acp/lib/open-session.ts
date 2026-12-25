/**
 * Whether a session a paired computer names may act for its chat right now: the one test of a shared dev server (`lib/preview.ts`) and of a coding
 * agent's calls to the person's MCP servers (`mcp-proxy.ts`).
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { isDeviceInScope, resolveThreadProject } from "../../devices/lib/scope";
import { isAccountDeletionUnderway } from "../../gdpr/deletion-guard";
import { isThreadLocked } from "../../lib/thread-lock";
import { isHostRunThread } from "./host-thread";

type Session = Doc<"acpSessions">;

export type OpenSessionRefusal = "ended" | "locked" | "not_allowed" | "unknown_session";

/** The session is this device's own, open and its chat's newest; the chat is its owner's, not locked, not going, and one the computer may be used in. */
export const judgeOpenSession = async (
    ctx: Pick<QueryCtx, "db">,
    session: Session | null,
    device: Doc<"devices"> | null,
): Promise<OpenSessionRefusal | { session: Session; userId: string }> => {
    // A server over SSH and a machine paired by code have no window to ask in.
    if (!device?.encryptedSecret || device.viaDeviceId !== undefined || device.transport !== undefined) {
        return "unknown_session";
    }

    if (!session || session.userId !== device.userId || session.deviceId !== device._id) {
        return "unknown_session";
    }

    if (session.status === "ended") {
        return "ended";
    }

    const thread = await ctx.db.threads.findFirst({ where: { _id: session.threadId, userId: device.userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined || !isHostRunThread(thread)) {
        return "unknown_session";
    }

    // The app shows the chat's newest session: an older one that is still open would act out of sight.
    const newest = await ctx.db.acpSessions.findFirst({ orderBy: [{ _creationTime: "desc" }], where: { threadId: thread._id } });

    if (newest?._id !== session._id) {
        return "unknown_session";
    }

    if (isThreadLocked(thread)) {
        return "locked";
    }

    if (await isAccountDeletionUnderway(ctx as MutationCtx, device.userId)) {
        return "not_allowed";
    }

    return isDeviceInScope(device, await resolveThreadProject(ctx as MutationCtx, thread, device.userId, [device], { primary: true }))
        ? { session, userId: device.userId }
        : "not_allowed";
};
