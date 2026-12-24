import type { Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import type { PolicySpace } from "./policy-space";
import { spaceOfSession, threadPolicySpace } from "./policy-space";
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
 * The chat a caller may read, for a session action that is not the chat's own run (translating a reply, speaking one): the id back
 * when the chat is the caller's or they pass the read gate (a collaborator, a grantee), else `undefined`. A chat that is not found,
 * or that the caller may not read, is ignored, so naming one cannot pick a looser space; the action then works from the session's
 * space. Hand the result to `sessionPolicySpace` with `admitted`.
 */
export const readableThreadId = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, threadId?: string): Promise<string | undefined> => {
    if (threadId === undefined) {
        return undefined;
    }

    const thread = await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

    if (thread === null) {
        return undefined;
    }

    if (thread.userId === userId) {
        return threadId;
    }

    const gate = await ctx.runQuery(internal.chat.functions.gateThreadAction, { level: "read", threadId: threadId as Id<"threads">, userId });

    return gate.outcome === "ok" ? threadId : undefined;
};
