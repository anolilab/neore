import { callerSignInStanding, refuseEndedSignIn, type StandingCtx } from "./caller-session";

/** Refuses a caller whose sign-in is not live now ({@link refuseEndedSignIn}). */
export const requireLiveSignIn = async (ctx: StandingCtx): Promise<void> => {
    refuseEndedSignIn(await callerSignInStanding(ctx));
};
