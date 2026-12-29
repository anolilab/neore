import { LunoraError } from "lunorash/server";

import type { QueryCtx } from "../../_generated/server";
import { isAccountClosed } from "../../organization-security/access-rows";
import { readApiKeyIdentity } from "../../public-api/identity";
import { callerSignInStandingOrThrow, refuseEndedSignIn, refuseUnreadSignIn } from "./caller-session";

/** A procedure's own context, or that of an internal function an action called: it carries the same caller, without `user`. */
type HandOutCtx = Pick<QueryCtx, "auth" | "db" | "now"> & { user?: { impersonatedBy?: string | null; userId: string } };

/**
 * What a procedure that hands out a credential asks first, in the mutation that writes it: a live sign-in of the person's own
 * ({@link refuseEndedSignIn}), of an account that may act. A read that fails is neither, and asks to try again.
 *
 * An API key is a sign-in of its own kind. It names no session, and the door checks it on every request (`src/server.ts`). It is refused
 * unless the procedure is one the public API offers and says `apiKey: "allowed"`.
 */
export const requireLiveSignIn = async (ctx: HandOutCtx, { apiKey = "refused" }: { apiKey?: "allowed" | "refused" } = {}): Promise<void> => {
    const userId = ctx.user?.userId ?? ctx.auth.userId ?? "";
    const isApiKey = readApiKeyIdentity(await ctx.auth.getIdentity().catch(refuseUnreadSignIn), userId) !== null;

    if (isApiKey && apiKey === "refused") {
        throw new LunoraError("FORBIDDEN", "An API key cannot do this. Open Neore instead");
    }

    const [standing, isClosed] = await Promise.all([
        isApiKey ? ("own" as const) : callerSignInStandingOrThrow({ auth: ctx.auth, db: ctx.db, now: ctx.now, user: ctx.user ?? { userId } }),
        isAccountClosed(ctx, userId),
    ]).catch(refuseUnreadSignIn);

    refuseEndedSignIn(standing);

    if (isClosed) {
        throw new LunoraError("FORBIDDEN", "This account cannot be used now");
    }
};
