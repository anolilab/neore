import { readCallerSignIn, refuseEndedSignIn, refuseUnreadSignIn, type StandingCtx } from "./caller-session";

/** Refuses a caller whose sign-in is not live now ({@link refuseEndedSignIn}), or could not be read. */
export const requireLiveSignIn = async (ctx: StandingCtx): Promise<void> => {
    refuseEndedSignIn(await readCallerSignIn(ctx).catch(refuseUnreadSignIn));
};
