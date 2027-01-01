import { api } from "@neore/backend/api";
import { useQuery } from "@tanstack/react-query";

import { useAction } from "@/lib/lunora/crpc";

/** The page's own read: usage per day of the account's time zone and per model, over the last `days` days. Fetched only once the page is open. */
export const useUsageByDay = (days: number) => {
    const fetchUsage = useAction(api.saas.usage_functions.getMyUsageByDay);

    return useQuery({
        queryFn: () => fetchUsage({ days }),
        queryKey: ["usage", "by-day", days],
        refetchInterval: 5 * 60_000,
        retry: 1,
        staleTime: 2 * 60_000,
    });
};
