import type { UseQueryResult } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import type { NativeAgentQuota } from "@/lib/native/agent-quotas";
import { readAgentQuotas } from "@/lib/native/agent-quotas";
import { useNativeCapability } from "@/lib/native/use-native-capability";

/** How often the desktop app is asked again what is left of a plan. */
const REFRESH_MS = 60_000;

/** What the agents on this desktop app said is left of their plans. Every view asks here, so they share one answer. Never asked in a browser. */
const useAgentQuotas = ({ enabled = true }: { enabled?: boolean } = {}): UseQueryResult<NativeAgentQuota[]> => {
    const isSupported = useNativeCapability("agent-quotas");
    const { data: session } = useAuthSession();

    return useQuery({
        enabled: enabled && isSupported,
        queryFn: readAgentQuotas,
        // By account: what one person read here is not shown to the next one before the shell answers.
        queryKey: ["usage", "agent-quotas", session?.user.id ?? null],
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });
};

export default useAgentQuotas;
