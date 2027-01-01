import type { HttpActionCtx } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { requestSignIn, requestSignInIsGrant } from "../../auth/lib/request-sign-in";
import type { NotTypedMarks } from "../../lib/not-typed-text";

/**
 * The not-typed marks (`lib/not-typed-text.ts`) of what a request's sign-in writes as `userId`: `impersonated` for an
 * admin acting as them or a sign-in that cannot be confirmed as theirs (no session, or one gone), `extension` for a
 * browser extension's grant or a grant whose app cannot be told (`auth/lib/sign-in-standing.ts`). Only ever restricts.
 */
export const signInMarks = async (context: Pick<HttpActionCtx, "auth" | "runQuery">, userId: string): Promise<NotTypedMarks> => {
    // Never throws: a failed read is a sign-in that cannot be confirmed.
    const identity = await context.auth.getIdentity().catch(() => null);
    const signIn = requestSignIn(identity);

    if (signIn === undefined) {
        return { impersonated: true };
    }

    const placed = await context
        .runQuery(internal.auth.session_organization.getSessionOrganizationForCap, { sessionId: signIn, userId, viaGrant: requestSignInIsGrant(identity) })
        .catch(() => null);

    if (placed === null || placed.impersonating === true) {
        return { impersonated: true };
    }

    return placed.extension === true ? { draft: "extension" } : {};
};
