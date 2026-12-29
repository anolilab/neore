import { useLingui } from "@lingui/react/macro";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useCRPC } from "@/lib/lunora/crpc";
import { readAgentQuotas } from "@/lib/native/agent-quotas";
import { useNativeCapability } from "@/lib/native/use-native-capability";
import { referenceNow } from "@/lib/reference-time";

/** How often an open view reads its times again: a window that resets while it is shown goes back to empty. */
const REFRESH_MS = 60_000;

/**
 * The limits of the signed-in person: today's allowance per kind of message, the credits the active organization gives, and in the
 * desktop app what each coding agent last said of its own plan. For Usage settings and the Limits tab of the usage page.
 */
export const useUsageLimits = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const [now, setNow] = useState(referenceNow);
    const hasAgentQuotas = useNativeCapability("agent-quotas");
    const { data: organization } = useAuthActiveOrganization();
    const { data: session } = useAuthSession();

    useEffect(() => {
        const timer = setInterval(() => setNow(referenceNow()), REFRESH_MS);

        return () => clearInterval(timer);
    }, []);

    const limits = useQuery({ ...crpc.chat.functions.getMessageRateLimit.queryOptions({ now }, { live: false }), placeholderData: keepPreviousData });
    const creditsQuery = crpc.auth.billing.getMemberCredits.queryOptions({}, { live: false });
    // The server answers for the active organization, which the arguments do not name: another one's balance must not show under this name.
    const credits = useQuery({ ...creditsQuery, queryKey: [...creditsQuery.queryKey, organization?.id ?? null] });
    const agents = useQuery({
        enabled: hasAgentQuotas,
        queryFn: readAgentQuotas,
        // By account: what one person read here is not shown to the next one before the shell answers.
        queryKey: ["usage", "agent-quotas", session?.user.id ?? null],
        refetchInterval: REFRESH_MS,
        staleTime: 0,
    });

    const daily = limits.data
        ? [
              { ...limits.data.text, label: t`Text messages` },
              { ...limits.data.image, label: t`Images` },
              { ...limits.data.video, label: t`Videos` },
              { ...limits.data.audio, label: t`Audio` },
          ].filter((limit) => limit.capacity > 0)
        : [];
    // Without a record of its own a member is not charged, so there is no balance to show.
    const balance = organization && credits.data && (credits.data.usedCredits > 0 || credits.data.creditOverride !== null) ? credits.data : undefined;

    return { agents, balance, daily, hasAgentQuotas, limits, now, organization };
};
