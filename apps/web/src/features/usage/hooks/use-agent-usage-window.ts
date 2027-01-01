import { focusManager, useQuery } from "@tanstack/react-query";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import type { NativeAgentWindowUse } from "@/lib/native/agent-usage-window";
import { readAgentUsageWindow } from "@/lib/native/agent-usage-window";
import { useNativeCapability } from "@/lib/native/use-native-capability";

/** Asking makes the desktop app read the agents' logs. */
const READ_EVERY_MS = 60_000;

/** What this computer's agents used in the five hours that go on at `now`, asked only while the page is on screen. */
export const useAgentUsageWindow = (now: number): NativeAgentWindowUse[] => {
    const isSupported = useNativeCapability("agent-usage-window");
    const { data: session } = useAuthSession();
    const { data = [] } = useQuery({
        // TanStack Query stops the interval in a hidden page and asks again once it is shown, but its first question would go out in one opened hidden.
        enabled: () => isSupported && focusManager.isFocused(),
        queryFn: readAgentUsageWindow,
        // By account, as the limits themselves.
        queryKey: ["usage", "agent-usage-window", session?.user.id ?? null],
        refetchInterval: READ_EVERY_MS,
        // The logs may be read for the account right now: the next minute asks again.
        retry: false,
        staleTime: READ_EVERY_MS,
    });

    return data.filter(({ to }) => to > now);
};
