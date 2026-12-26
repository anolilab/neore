import { LunoraError } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { signInStanding } from "../auth/lib/sign-in-standing";
import type { SessionSignIn } from "./rules";

/** The owner's own web session, from the primary. An app's grant or a session another person opened is not one. */
export const requireOwnSession = async (ctx: MutationCtx, sessionId: string | null, userId: string): Promise<SessionSignIn> => {
    const session = sessionId === null ? null : await ctx.db.session.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("session", sessionId) } });

    if (!session || signInStanding(session, { now: ctx.now, userId, viaGrant: false }) !== "own" || session.clientGrant === "mobile") {
        throw new LunoraError("FORBIDDEN", "Open Neore in your browser to change the organization's security settings");
    }

    return {
        impersonated: false,
        kind: "session",
        ...((session.secondFactorKind === "passkey" || session.secondFactorKind === "totp") && { secondFactorKind: session.secondFactorKind }),
        ...(session.signInMethod && { signInMethod: session.signInMethod }),
        ...(session.ssoOrganizationId && { ssoOrganizationId: session.ssoOrganizationId }),
    };
};
