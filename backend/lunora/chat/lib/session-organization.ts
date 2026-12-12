import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { requestSignIn, requestSignInIsGrant } from "../../auth/lib/request-sign-in";
import { logger } from "../../lib/logger";

const sessionLogger = logger.scope("session-organization");

/** The space a request's own sign-in is in: an organization, the personal space, or none the server could confirm. */
export type SessionOrganization = { kind: "organization"; organizationId: string } | { kind: "personal" } | { kind: "unknown" };

/**
 * The organization a request's own sign-in is active in, read on the server (`getSessionOrganizationForCap`), never from what the
 * request sends. For the actions that open a thread's context (a summary, a prompt rewrite): they name the run's space only so a
 * thread with no organization of its own is read in the caller's, and the thread's own organization stays the one that applies.
 *
 * A verified personal space is `personal`; a sign-in that names no session, one the server cannot place (gone, expired, another
 * person's) and a lookup that failed are `unknown`, which no caller reads as the personal space: a thread with no organization
 * of its own then goes without idle notes (`sessionOrganizationUnknown`).
 */
export const readSessionOrganization = async (ctx: Pick<ActionCtx, "auth" | "runQuery">, userId: string): Promise<SessionOrganization> => {
    try {
        const identity = await ctx.auth.getIdentity();
        const sessionId = requestSignIn(identity);

        if (sessionId === undefined) {
            return { kind: "unknown" };
        }

        const placed = await ctx.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, {
            sessionId,
            userId,
            viaGrant: requestSignInIsGrant(identity),
        });

        if (placed === null) {
            return { kind: "unknown" };
        }

        return placed.organizationId === null ? { kind: "personal" } : { kind: "organization", organizationId: placed.organizationId };
    } catch (error: unknown) {
        // The class only: the lookup's own message may name the session or the person.
        sessionLogger.warn("The session's organization could not be read; the thread's idle notes are left out unless it has an organization of its own", {
            error: (error as Error | undefined)?.constructor?.name,
        });

        return { kind: "unknown" };
    }
};

/** What a summary or optimizer action is handed of the session's space: the organization when there is one, or that it is unknown. */
export const sessionOrganizationArgs = (placed: SessionOrganization): { organizationId?: string; sessionOrganizationUnknown?: true } => {
    if (placed.kind === "organization") {
        return { organizationId: placed.organizationId };
    }

    return placed.kind === "unknown" ? { sessionOrganizationUnknown: true } : {};
};
