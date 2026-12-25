import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { LIVE_META_KEY } from "@neore/client-runtime";
import { useQuery } from "@tanstack/react-query";

import { createLunoraActionQueryOptions, useLunora } from "@/lib/lunora/crpc";

const FIVE_MINUTES_MS = 5 * 60_000;

type SecurityFeatures = ReturnOf<typeof api.organization_security.functions.getSecurityFeatures>;

/** Which security features the owner of `organizationId` may set up, by the server's answer. `undefined` until it is known, and after a failed read. */
export const useSecurityFeatures = (organizationId: string | undefined): SecurityFeatures | undefined => {
    const options = createLunoraActionQueryOptions(useLunora(), api.organization_security.functions.getSecurityFeatures, {});

    return useQuery({
        ...options,
        enabled: organizationId !== undefined,
        // An action has no subscription.
        meta: { [LIVE_META_KEY]: false },
        queryKey: [...options.queryKey, organizationId],
        staleTime: FIVE_MINUTES_MS,
    }).data;
};
