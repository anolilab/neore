/** The calls of the coding-agent sign-in screen. The answers are read from the server and never saved: the link and the agent's words are on the live row only. */
import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

export type SignInClient = Pick<LunoraClient, "action" | "mutation" | "query">;

/** A computer's agents with their sign-in state and each agent's latest sign-in; `null` for a device that signs nothing in (a server). */
export type AgentAuth = NonNullable<ReturnOf<typeof api.devices.auth.getAgentAuth>>;

export const readAgentAuth = async (client: SignInClient, deviceId: string): Promise<AgentAuth | null> =>
    await client.query(api.devices.auth.getAgentAuth, { deviceId: deviceId as Id<"devices"> });

/** Whether the server has the sign-in rollout on for this account (the answer every client reads; the phone's own client cannot read remote flags). An action: it is sent now or it fails. */
export const readSignInRelay = async (client: SignInClient): Promise<boolean> => {
    const { agentSignInRelay } = await client.action(api.devices.relay_flags.getRelayFlags, {});

    return agentSignInRelay;
};

// `onlineOnly`: a sign-in held for later would start on a reconnect, long after the person stopped looking.
const ONLINE_ONLY = { onlineOnly: true } as const;

export const checkAgent = async (client: SignInClient, deviceId: string, agentKey: string): Promise<void> => {
    await client.mutation(api.devices.auth.checkAgentAuth, { agentKey, deviceId: deviceId as Id<"devices"> }, ONLINE_ONLY);
};

export const cancelSignIn = async (client: SignInClient, deviceId: string, agentKey: string): Promise<void> => {
    await client.mutation(api.devices.auth.cancelAgentSignIn, { agentKey, deviceId: deviceId as Id<"devices"> }, ONLINE_ONLY);
};

export const signOutAgent = async (client: SignInClient, deviceId: string, agentKey: string): Promise<void> => {
    await client.mutation(api.devices.auth.signOutAgent, { agentKey, deviceId: deviceId as Id<"devices"> }, ONLINE_ONLY);
};

export const startSignIn = async (client: SignInClient, deviceId: string, agentKey: string, methodId: string): Promise<void> => {
    await client.mutation(api.devices.auth.startAgentSignIn, { agentKey, deviceId: deviceId as Id<"devices">, methodId }, ONLINE_ONLY);
};
