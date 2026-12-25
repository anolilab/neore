"use client";

/**
 * The two relay rollouts (`agent-sign-in-relay`, `connector-sign-in-card`) as the server answers them for the signed-in account, the one source the web, the
 * desktop app (which loads the web app) and the phone share. Not PostHog's browser client: that one can say something else than the server does, and nothing
 * here may ask after any other flag (the action takes no argument).
 *
 * Held in memory by the query cache, never saved. Asked when the first reader mounts (and kept 30 minutes after the last one leaves), for another account (the key holds the account) and again when the
 * connection returns. A later read that fails keeps the account's earlier answer; a first read that fails, no token and a signed-out visitor all read as off, and one
 * that is still out says `isChecking` so a screen can wait instead of showing "not available".
 */
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { LIVE_META_KEY } from "@neore/client-runtime";
import { useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { createLunoraActionQueryOptions, useLunora, useLunoraAuth } from "@/lib/lunora/crpc";

const THIRTY_MINUTES_MS = 30 * 60_000;

type RelayFlags = ReturnOf<typeof api.devices.relay_flags.getRelayFlags>;

/** What every flag reads while nothing is known: the first failed read, no account, no answer yet. */
const FLAGS_OFF: RelayFlags = { agentSignInRelay: false, connectorSignInCard: false };

export const useRelayFlags = (): { flags: RelayFlags; isChecking: boolean } => {
    const client = useLunora();
    const { isAuthenticated, isLoading: isAuthLoading } = useLunoraAuth();
    const { data: session, isPending: isSessionPending } = useAuthSession();
    const userId = isAuthenticated ? session?.user?.id : undefined;
    const options = createLunoraActionQueryOptions(client, api.devices.relay_flags.getRelayFlags, {});
    const { data, isPending } = useQuery({
        ...options,
        enabled: userId !== undefined,
        gcTime: THIRTY_MINUTES_MS,
        // An action has no subscription; say so for the live-query manager too.
        meta: { [LIVE_META_KEY]: false },
        queryKey: [...options.queryKey, userId],
        refetchOnReconnect: "always",
        refetchOnWindowFocus: false,
        // A first read that fails is off at once and stays so until the connection returns or the entry is dropped (no retry, none on a later mount): the 30-a-minute limit is shared with the phone.
        retry: false,
        retryOnMount: false,
        staleTime: THIRTY_MINUTES_MS,
    });

    return {
        flags: data ?? FLAGS_OFF,
        isChecking: isAuthLoading || isSessionPending || (userId !== undefined && isPending),
    };
};

/** One rollout: the flag by its name in the answer. */
export const useRelayFlag = (name: keyof RelayFlags): { isChecking: boolean; isOn: boolean } => {
    const { flags, isChecking } = useRelayFlags();

    return { isChecking, isOn: flags[name] };
};
