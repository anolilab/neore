import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { useInfiniteQuery } from "@tanstack/react-query";

import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useLunora } from "@/lib/lunora/crpc";

import type { SharingHistoryItemKind, SharingHistoryPage } from "../lib/describe-event";

export const SHARING_HISTORY_ROOT = "sharing-history";

export type SharingHistoryScope = { projectId: string; view: "project" } | { threadId: string; view: "thread" } | { view: "mine" | "organization" };

export interface SharingHistoryFilters {
    itemKind?: SharingHistoryItemKind;
    kind?: string;
    personId?: string;
}

/**
 * One view of the sharing history, a page at a time. Not live: the rows are written from other people's shards, so a subscription
 * would never hear of one. It reads again each time it is opened.
 */
export const useSharingHistory = (scope: SharingHistoryScope, filters: SharingHistoryFilters = {}) => {
    const client = useLunora();
    const userId = useAuthSession().data?.user.id;
    const organizationId = useAuthActiveOrganization().data?.id ?? null;

    return useInfiniteQuery({
        enabled: userId !== undefined,
        initialPageParam: null as string | null,
        queryFn: async ({ pageParam }: { pageParam: string | null }): Promise<SharingHistoryPage> =>
            await client.query(api.sharing_history.functions.listSharingHistory, {
                cursor: pageParam,
                view: scope.view,
                ...(scope.view === "project" && { projectId: scope.projectId as Id<"projects"> }),
                ...(scope.view === "thread" && { threadId: scope.threadId as Id<"threads"> }),
                ...filters,
            }),
        getNextPageParam: (last: SharingHistoryPage): string | undefined => last.continueCursor ?? undefined,
        // The account and organization are in the key, so a switch never shows the other's rows.
        queryKey: [SHARING_HISTORY_ROOT, userId, organizationId, scope, filters],
        staleTime: 0,
    });
};
