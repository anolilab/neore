import { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";

import { useAction } from "@/lib/lunora/crpc";

/** The gateway keeps, and answers for, this many days. */
const MOST_DAYS = 90;

/** The page's own read: usage per UTC day and model over the last `days` days. Fetched only once the page is open. */
export const useUsageByDay = (days: number, enabled = true) => {
    const fetchUsage = useAction(api.saas.usage_functions.getMyUsageByDay);

    return useQuery({
        enabled,
        queryFn: () => fetchUsage({ days }),
        queryKey: ["usage", "by-day", days],
        refetchInterval: 5 * 60_000,
        retry: 1,
        staleTime: 2 * 60_000,
    });
};

/**
 * The rows of twice as many days, to compare a period with the one before it. Both windows are counted back from now, so the
 * period before is what is in here and not in `days`. `undefined` while it loads, when it fails, and for a period that reaches back too far.
 */
export const useUsageOfTwice = (days: number) => useUsageByDay(days * 2, days * 2 <= MOST_DAYS).data?.rows;
