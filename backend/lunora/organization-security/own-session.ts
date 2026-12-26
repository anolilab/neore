import { LunoraError } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { signInStanding } from "../auth/lib/sign-in-standing";
import type { SessionSignIn } from "./rules";

/** A change that decides who signs in, or whose access is closed, needs a sign-in or a code this recent. */
export const FRESH_PROOF_WINDOW_MS = 15 * 60 * 1000;

/** `FORBIDDEN` with this in `data.code`: the sign-in is older than that. */
export const FRESH_SIGN_IN_REQUIRED = "FRESH_SIGN_IN_REQUIRED";

export const isRecentProof = (session: { authenticatedAt?: number | null; secondFactorAt?: number | null }, now: number): boolean =>
    now - Math.max(session.authenticatedAt ?? 0, session.secondFactorAt ?? 0) <= FRESH_PROOF_WINDOW_MS;

/** The owner's own web session, from the primary. An app's grant or a session another person opened is not one. */
export const requireOwnSession = async (
    ctx: MutationCtx,
    sessionId: string | null,
    userId: string,
    { isRecent = false }: { isRecent?: boolean } = {},
): Promise<SessionSignIn> => {
    const session = sessionId === null ? null : await ctx.db.session.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("session", sessionId) } });

    if (!session || signInStanding(session, { now: ctx.now, userId, viaGrant: false }) !== "own" || session.clientGrant === "mobile") {
        throw new LunoraError("FORBIDDEN", "Open Neore in your browser to do this");
    }

    if (isRecent && !isRecentProof(session, ctx.now)) {
        throw new LunoraError("FORBIDDEN", "Confirm that it is you first", { data: { code: FRESH_SIGN_IN_REQUIRED } });
    }

    return {
        impersonated: false,
        kind: "session",
        startedAt: session.authenticatedAt ?? session.createdAt,
        ...(session.secondFactorAt !== undefined && { secondFactorAt: session.secondFactorAt }),
        ...((session.secondFactorKind === "passkey" || session.secondFactorKind === "totp") && { secondFactorKind: session.secondFactorKind }),
        ...(session.signInMethod && { signInMethod: session.signInMethod }),
        ...(session.ssoOrganizationId && { ssoOrganizationId: session.ssoOrganizationId }),
    };
};
