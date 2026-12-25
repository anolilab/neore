import type { LunoraFlags } from "@lunora/flags";

/** The PostHog flag that switches the sign-in of coding agents from another device on, per account. The web reads it itself (`features/devices/components/agent-sign-in.tsx`). */
export const AGENT_SIGN_IN_RELAY_FLAG = "agent-sign-in-relay";

/** The read itself, over the request's `ctx.flags`, for `userId` named outright (the caller's own, never from arguments): `false` for anything it cannot tell. */
export const readAgentSignInRelay = async (flags: Pick<LunoraFlags, "boolean">, userId: string): Promise<{ isOn: boolean }> => {
    try {
        return { isOn: await flags.boolean(AGENT_SIGN_IN_RELAY_FLAG, false, { targetingKey: userId }) };
    } catch {
        return { isOn: false };
    }
};
