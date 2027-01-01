import { LunoraError } from "lunorash/server";

import type { StandingCtx } from "./caller-session";
import { callerSignInStanding } from "./caller-session";

/**
 * Refuses, in the caller's `words`, everybody but the person themselves on their own live sign-in to the web or a first-party app: an admin acting as them, a browser
 * extension's grant, an API key, and a sign-in that names no session, has ended or cannot be read.
 */
export const requireOwnSignIn = async (ctx: StandingCtx, words: { impersonated?: string; other: string }): Promise<void> => {
    const standing = await callerSignInStanding(ctx);

    if (standing !== "own") {
        throw new LunoraError("FORBIDDEN", (standing === "impersonated" ? words.impersonated : undefined) ?? words.other);
    }
};
