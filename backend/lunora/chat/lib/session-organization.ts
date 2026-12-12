import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { requestSignIn, requestSignInIsGrant } from "../../auth/lib/request-sign-in";
import { logger } from "../../lib/logger";

const sessionLogger = logger.scope("session-organization");

/**
 * The organization a request's own sign-in is active in, read on the server (`getSessionOrganizationForCap`), never from what the
 * request sends. For the actions that open a thread's context (a summary, a prompt rewrite): they name the run's space only so a
 * thread with no organization of its own is read in the caller's, and the thread's own organization stays the one that applies.
 * `null` for the personal space and for a sign-in that cannot be placed or read: those read as the person's own opt-in, as a
 * request that named no organization did.
 */
export const readSessionOrganization = async (ctx: Pick<ActionCtx, "auth" | "runQuery">, userId: string): Promise<string | null> => {
    try {
        const identity = await ctx.auth.getIdentity();
        const sessionId = requestSignIn(identity);

        if (sessionId === undefined) {
            return null;
        }

        const placed = await ctx.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, {
            sessionId,
            userId,
            viaGrant: requestSignInIsGrant(identity),
        });

        return placed?.organizationId ?? null;
    } catch (error: unknown) {
        // The class only: the lookup's own message may name the session or the person.
        sessionLogger.warn("The session's organization could not be read; the personal space applies", {
            error: (error as Error | undefined)?.constructor?.name,
        });

        return null;
    }
};
