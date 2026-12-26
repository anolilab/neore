import { LunoraError } from "lunorash/server";

import type { Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { authLogger } from "../../lib/logger";
import { hasNotTypedMarks, type NotTypedMarks } from "../../lib/not-typed-text";
import { requestSignIn, requestSignInIsGrant } from "./request-sign-in";
import { notTypedMarksOfStanding, type SignInStanding, signInStanding } from "./sign-in-standing";

type CallerCtx = MutationCtx & { user: { impersonatedBy?: string | null; userId: string } };
export type StandingCtx = Pick<QueryCtx, "auth" | "db" | "now"> & { user: { impersonatedBy?: string | null; userId: string } };

/** How the sign-in `signIn` stands for `userId` (`sign-in-standing.ts`), read from the primary; `null` when it is gone. A read that fails throws: it says nothing about the sign-in. */
export const standingOfSignIn = async (
    ctx: Pick<QueryCtx, "db" | "now">,
    { signIn, userId, viaGrant }: { signIn: string; userId: string; viaGrant: boolean },
): Promise<SignInStanding | null> => {
    // From the primary: a replica can still hold a session just ended, or not yet hold one just made.
    const session = await ctx.db.session.findFirst({ consistency: "primary", where: { _id: signIn as Id<"session"> } });

    return signInStanding(session, { now: ctx.now, userId, viaGrant });
};

/** {@link callerSignInStanding}, except that a read that fails throws. */
export const readCallerSignIn = async (ctx: StandingCtx): Promise<SignInStanding | null> => {
    if (ctx.user.impersonatedBy) {
        return "impersonated";
    }

    const identity = await ctx.auth.getIdentity();
    const signIn = requestSignIn(identity);

    return signIn === undefined ? null : await standingOfSignIn(ctx, { signIn, userId: ctx.user.userId, viaGrant: requestSignInIsGrant(identity) });
};

/**
 * How the request's own sign-in stands for the caller (`sign-in-standing.ts`), read from the primary: `impersonated` for an admin acting
 * as them, `null` when the sign-in cannot be verified as theirs (none named, gone, another user's, expired, or its row unreadable). A
 * caller that hands something only the owner's own apps may have asks for `"own"` and nothing else.
 */
export const callerSignInStanding = async (ctx: StandingCtx): Promise<SignInStanding | null> => await readCallerSignIn(ctx).catch(() => null);

/** For a check that could not read the sign-in: it may be live, so the person is asked to try again, not to sign in again. */
export const refuseUnreadSignIn = (cause: unknown): never => {
    authLogger.warn("[auth] could not read the caller's sign-in", { error: cause });

    throw new LunoraError("SERVICE_UNAVAILABLE", "Your sign-in could not be checked. Try again in a moment");
};

/**
 * Refuses a sign-in that has ended, or is an admin's acting as the person. For a procedure that hands out a credential which outlives the
 * sign-in: the Worker's own check remembers a passed one for a few seconds (`organization-security/access-reader.ts`), and
 * `ctx.user.impersonatedBy` is empty once the session's row is gone.
 */
export const refuseEndedSignIn = (standing: SignInStanding | null): void => {
    if (standing === null) {
        throw new LunoraError("UNAUTHORIZED", "Your sign-in has ended. Sign in again");
    }

    if (standing === "impersonated") {
        throw new LunoraError("FORBIDDEN", "Not available while impersonating");
    }
};

/**
 * The not-typed marks (`lib/not-typed-text.ts`) of what a cRPC caller sends: `impersonated` for an admin acting as the
 * owner or a sign-in whose session row cannot be read as theirs (none named, gone, another user's or expired, as an
 * ended impersonation whose token has not yet expired), `extension` for a browser extension's grant or a grant whose
 * app cannot be told (`sign-in-standing.ts`). A steer or local turn sent so is saved marked. Fails closed: only a live,
 * unmarked web session of the caller's own, or a grant of their own desktop or phone app, marks nothing. The same rule
 * as `/chat/start`'s and `/chat/edit`'s session reads.
 */
export const callerSessionMarks = async (ctx: CallerCtx): Promise<NotTypedMarks> => notTypedMarksOfStanding(await callerSignInStanding(ctx));

/**
 * Whether what a cRPC caller answers may NOT count as the owner's own ({@link callerSessionMarks} marks it): an approval,
 * question or secret answered so marks its continuation impersonated (`claimToolApproval`'s `answeredByImpersonator`).
 * The saved-login verdict refuses it.
 */
export const callerSessionNotOwn = async (ctx: CallerCtx): Promise<boolean> => hasNotTypedMarks(await callerSessionMarks(ctx));
