import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { callOnShard } from "../../lib/cross-shard";
import type { PolicySpace } from "./policy-space";
import { OrganizationModelPolicyError, spaceOfSession, spaceOfThread, threadPolicySpace } from "./policy-space";
import { readSessionOrganization, sessionOrganizationArgs } from "./session-organization";

/**
 * The space a session action's model call is in, whose organization's model list applies. Read from the request's own sign-in
 * (`readSessionOrganization`), never from `ctx.user.activeOrganization`, which a grant sign-in (the phone app, the browser
 * extension: `gsid`, no session) reads as personal. A sign-in that cannot be placed, on a call with no organization of its own,
 * is refused. With a `threadId` the caller owns (or, `admitted`, may read), the chat's space is used (its owner's membership decides); a chat that is not the
 * caller's is ignored, so naming one cannot pick another space.
 */
export const sessionPolicySpace = async (
    ctx: Pick<ActionCtx, "auth" | "runQuery">,
    userId: string,
    threadId?: string,
    /** The caller was admitted to the chat (a collaborator's side question): its space holds whoever owns it, judged by the owner's membership. */
    admitted = false,
): Promise<PolicySpace> => {
    const session = sessionOrganizationArgs(await readSessionOrganization(ctx, userId));

    if (threadId !== undefined) {
        // A chat that cannot be read is refused (`OrganizationModelPolicyError`), never answered with the session's space: that would let a failed
        // read turn the chat's own organization into the one the person happens to work in.
        const space = await threadPolicySpace(ctx, threadId, session.organizationId ?? null, undefined, session.sessionOrganizationUnknown === true);

        if (admitted || space.policyUserId === userId) {
            return space;
        }
    }

    return spaceOfSession(session);
};

/**
 * The chat a caller may read, with its row: their own, or one they pass the read gate for (a collaborator, a grantee, an organization
 * member). A chat that is not found, or that they may not read, is `undefined`.
 *
 * An organization reader (a chat shared with the organization) counts: the call reads the chat only to place its space and hands nothing of
 * it to the reader, so the grant-only gate that every content path keeps does not apply, and the reader is judged by the chat owner's membership.
 *
 * A shared chat lives on its OWNER's shard, and a session action runs on the caller's, where the row is not: the owner is found from
 * the grant (`getGrantOwner`), and the gate and the row are read on that shard. A chat the grant names but whose shard cannot be read
 * is refused (`OrganizationModelPolicyError`), never answered with the session's space.
 */
const readableChat = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, threadId: string) => {
    const id = threadId as Id<"threads">;
    const local = await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: id });

    if (local !== null) {
        if (local.userId === userId) {
            return local;
        }

        const gate = await ctx.runQuery(internal.chat.functions.gateThreadAction, { allowOrganization: true, level: "read", threadId: id, userId });

        return gate.outcome === "ok" ? local : undefined;
    }

    const ownerId = await ctx.runQuery(internal.agent.sharing.getGrantOwner, { threadId, userId });

    if (!ownerId || ownerId === userId) {
        return undefined;
    }

    try {
        const gate = await callOnShard(
            internal.chat.functions.gateThreadAction,
            { allowOrganization: true, level: "read", threadId: id, userId },
            { shardKey: ownerId },
        );

        return gate.outcome === "ok"
            ? ((await callOnShard(internal.agent.threads.getThreadInternal, { threadId: id }, { shardKey: ownerId })) ?? undefined)
            : undefined;
    } catch {
        throw new OrganizationModelPolicyError();
    }
};

/**
 * The space of a call that carries the caller's own text, optionally about a chat they may read (translating a reply). A chat the caller
 * may read that has an organization of its own puts that organization's model list in force, judged by the chat owner's membership. Any
 * other chat, or none, leaves the call in the session's space, judged by the caller's own membership: a chat with no organization brings
 * none, and one the caller may not read or that is not found cannot pick a space.
 */
export const readerPolicySpace = async (ctx: Pick<ActionCtx, "auth" | "runQuery">, userId: string, threadId?: string): Promise<PolicySpace> => {
    const session = sessionOrganizationArgs(await readSessionOrganization(ctx, userId));
    const chat = threadId === undefined ? undefined : await readableChat(ctx, userId, threadId);

    return chat !== undefined && policyOrganizationOf(chat, null) !== null ? spaceOfThread(chat) : spaceOfSession(session);
};
