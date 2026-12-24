/**
 * The broadest tool mode a run may use, from the organization the run is in (`org-policy.md` §6a).
 *
 * Every tool-assembling path reads it: the agent's tool set (`buildAgentTools`) and the MCP app proxy. A run with a
 * thread takes the thread's organization, so a run cannot pick a space by the caller's active organization. A policy
 * that cannot be read caps the run at `ask`; the cap is never dropped on a read error.
 */
import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { requestSignIn, requestSignInIsGrant } from "../../auth/lib/request-sign-in";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { toolsLogger } from "../../lib/logger";
import type { MaxThreadMode } from "../../auth/lib/organization-policy";
import type { ToolPermissionMode } from "./tool-permissions";

/** The cap an organization's policy sets, `auto` for personal space (no organization). */
export const readPermissionCap = async (ctx: Pick<ActionCtx, "runQuery">, organizationId: string | null | undefined): Promise<ToolPermissionMode> => {
    if (!organizationId) {
        return "auto";
    }

    try {
        return await ctx.runQuery(internal.auth.organization_policy.getPermissionCapQuery, { organizationId });
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Organization permission cap unavailable; capping at ask:", error);

        return "ask";
    }
};

/** A run's cap and the space it was read in, so the run's other organization reads need not look the thread up again. */
export interface RunPermissionSpace {
    cap: ToolPermissionMode;
    /** The organization the cap came from, `null` for the personal space, `undefined` when the run's space could not be told (its thread could not be read). */
    organizationId: string | null | undefined;
}

/**
 * The cap for a run, with its space. A run with a thread takes its thread's organization; a run without one (headless, group turns)
 * takes the organization its caller names. A thread that cannot be read caps the run at `ask` and has no known space.
 */
export const readRunPermissionSpace = async (
    ctx: Pick<ActionCtx, "runQuery">,
    { organizationId, threadId }: { organizationId: string | null | undefined; threadId: string | undefined },
): Promise<RunPermissionSpace> => {
    if (threadId === undefined) {
        return { cap: await readPermissionCap(ctx, organizationId), organizationId: organizationId || null };
    }

    try {
        const thread = await ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        // A run whose thread cannot be found must not fall back to the personal space's `auto`.
        if (!thread) {
            toolsLogger.warn("[TOOLS] Run thread not found for its permission cap; capping at ask.");

            return { cap: "ask", organizationId: undefined };
        }

        // A thread's stored organization wins, then the one a temporary chat was started in (kept for the cap alone, as
        // the chat is not filed under it), so a later turn from another space cannot lift it. A thread with neither
        // (created before the stamp, or by a path that does not write one) takes the organization its run was started
        // from, so it is never uncapped by default.
        const space = policyOrganizationOf(thread, organizationId);

        return { cap: await readPermissionCap(ctx, space), organizationId: space };
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Run thread unavailable for its permission cap; capping at ask:", error);

        return { cap: "ask", organizationId: undefined };
    }
};

/** The cap alone: {@link readRunPermissionSpace}'s. */
export const readRunPermissionCap = async (
    ctx: Pick<ActionCtx, "runQuery">,
    run: { organizationId: string | null | undefined; threadId: string | undefined },
): Promise<ToolPermissionMode> => {
    const { cap } = await readRunPermissionSpace(ctx, run);

    return cap;
};

/**
 * The organization's ceiling on the thread mode for a run in `space` (as {@link readRunPermissionSpace} names it), for a run that reads
 * no thread mode of its own: a headless run, or one with no chat. `undefined` is no ceiling. The personal space reads nothing; a space
 * that could not be told, or a read that fails, is the lowest ceiling, `supervised`.
 */
export const readRunCeiling = async (
    ctx: Pick<ActionCtx, "runQuery">,
    space: string | null | undefined,
    userId: string,
): Promise<MaxThreadMode | undefined> => {
    if (space === undefined) {
        return "supervised";
    }

    if (!space) {
        return undefined;
    }

    try {
        return (await ctx.runQuery(internal.auth.organization_policy.getThreadModeCeilingQuery, { organizationId: space, userId })) ?? undefined;
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Organization thread mode ceiling unavailable; using supervised:", error);

        return "supervised";
    }
};

/**
 * A request's cap, and why its space could not be told when it could not. `unresolved` is set only when the cap fell
 * to `ask` for that reason, never by an organization's policy, so a refusal can name the way out instead of a policy.
 */
export interface RequestPermissionCap {
    cap: ToolPermissionMode;
    /** The space the session is in, set only for an organization: the ceiling on a thread-less call's mode is read for it. */
    organizationId?: string;
    /** `session`: the sign-in names no session, or one that is gone, expired or another user's. `unavailable`: the read failed. */
    unresolved?: "session" | "unavailable";
}

/**
 * The cap for a signed-in request with no thread (the MCP app proxy). An HTTP action does not load the session, so
 * the active organization is read the way `/chat/start` reads it: from the caller's session. A failed read caps at
 * `ask`, and so does a caller whose identity is missing or names no session (a bearer minted before it carried `sid`):
 * its space cannot be told, so it must not read as the personal space.
 */
export const readRequestPermissionCap = async (ctx: Pick<HttpActionCtx, "auth" | "runQuery">, userId: string): Promise<RequestPermissionCap> => {
    try {
        // The web app's session or an app grant's sign-in (`requestSignIn`), as `/chat/start` reads it. The caller is
        // already signed in (the proxy authenticates before it asks), so a missing identity or sign-in cannot mean the
        // personal space: its space cannot be told.
        const identity = await ctx.auth.getIdentity();
        const sessionId = requestSignIn(identity);

        if (sessionId === undefined) {
            toolsLogger.warn("[TOOLS] Request identity names no session; capping at ask.");

            return { cap: "ask", unresolved: "session" };
        }

        const session = await ctx.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, {
            sessionId,
            userId,
            viaGrant: requestSignInIsGrant(identity),
        });

        // A token whose session is gone or expired cannot be placed in a space either.
        if (!session) {
            toolsLogger.warn("[TOOLS] Request session cannot be validated; capping at ask.");

            return { cap: "ask", unresolved: "session" };
        }

        // Read here, not through `readPermissionCap`, so a failed policy read reaches the catch below as `unavailable`
        // instead of reading as the organization's own `ask`.
        return session.organizationId
            ? {
                  cap: await ctx.runQuery(internal.auth.organization_policy.getPermissionCapQuery, { organizationId: session.organizationId }),
                  organizationId: session.organizationId,
              }
            : { cap: "auto" };
    } catch (error: unknown) {
        toolsLogger.warn("[TOOLS] Request organization unavailable; capping at ask:", error);

        return { cap: "ask", unresolved: "unavailable" };
    }
};
