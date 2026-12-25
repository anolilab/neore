import { skipToken } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";

import { keepAcrossDayTurn, useUsageToday } from "./use-usage-today";

/**
 * The query of the year of days the heatmap draws. The overview sums its thinking tokens from the same days: one read for both, and every
 * day of the selected period is in it. Read once, not live: a year of aggregates would otherwise run again on every reply.
 */
export const useActivityDaysQuery = () => {
    const crpc = useCRPC();
    const { failed, today, zone } = useUsageToday();
    const query = crpc.usage.activity.getActivityHeatmap.queryOptions(today === undefined ? skipToken : { toDate: today }, { live: false });

    return { failed, query: keepAcrossDayTurn(query, `heatmap:${zone}`), today };
};
