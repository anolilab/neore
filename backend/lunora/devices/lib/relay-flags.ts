import type { LunoraFlags } from "@lunora/flags";

import { CONNECTOR_SIGN_IN_FLAG } from "../../agent/connector-state-shape";

/** The PostHog flag that switches the sign-in of coding agents from another device on, per account. */
export const AGENT_SIGN_IN_RELAY_FLAG = "agent-sign-in-relay";

/** The fixed answer every client reads: a client never names a flag. */
export interface RelayFlags {
    agentSignInRelay: boolean;
    connectorSignInCard: boolean;
}

const readOne = async (flags: Pick<LunoraFlags, "boolean">, key: string, userId: string): Promise<boolean> => {
    try {
        return await flags.boolean(key, false, { targetingKey: userId });
    } catch {
        return false;
    }
};

/**
 * The reads themselves, over the request's `ctx.flags`, for `userId` named outright (the caller's own, never from arguments). Each flag fails on its own:
 * `false` for anything it cannot tell, so one failing read does not switch the other off either.
 */
export const readRelayFlags = async (flags: Pick<LunoraFlags, "boolean">, userId: string): Promise<RelayFlags> => {
    const [agentSignInRelay, connectorSignInCard] = await Promise.all([
        readOne(flags, AGENT_SIGN_IN_RELAY_FLAG, userId),
        readOne(flags, CONNECTOR_SIGN_IN_FLAG, userId),
    ]);

    return { agentSignInRelay, connectorSignInCard };
};
