import { useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { readAgentResets } from "@/lib/native/agent-resets";
import { useNativeCapability } from "@/lib/native/use-native-capability";

/** Asking starts Codex on this computer, so an answer is kept for a while; one that found none is asked again when the tab opens. */
const STALE_MS = 5 * 60_000;

/** The resets in the plans of this computer's agents, and the key they are kept under. */
export const useAgentResets = () => {
    const isSupported = useNativeCapability("agent-resets");
    const { data: session } = useAuthSession();
    // By account, as the limits themselves: the next person must not see these before the shell answers.
    const queryKey = ["usage", "agent-resets", session?.user.id ?? null];
    const { data: resets = [] } = useQuery({
        enabled: isSupported,
        queryFn: readAgentResets,
        queryKey,
        refetchOnWindowFocus: false,
        retry: false,
        staleTime: (query) => ((query.state.data?.length ?? 0) > 0 ? STALE_MS : 0),
    });

    return { queryKey, resets };
};
