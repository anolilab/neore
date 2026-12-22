import { skipToken, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

/**
 * The chats something will write to again: a recurring task that keeps one, or a running pull request watch. A chat in the set is
 * never idle. The set is undefined until the read answers and when it was cut short, because then no chat is known to be
 * unscheduled (`isIdleThread` needs `scheduled === false`).
 */
export const useResumableThreadIds = (enabled: boolean): ReadonlySet<string> | undefined => {
    const crpc = useCRPC();
    const { data } = useQuery(crpc.chat.composite.getResumableThreadIds.queryOptions(enabled ? {} : skipToken));

    return useMemo(() => (data?.complete === true ? new Set(data.threadIds) : undefined), [data]);
};
