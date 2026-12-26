import { api } from "@neore/backend/api";
import type { AuditGroup } from "@neore/backend/organization-security/audit-kinds";
import { useInfiniteQuery } from "@tanstack/react-query";

import { useLunora } from "@/lib/lunora/crpc";

import type { AuditPage } from "../lib/describe-audit";

export interface AuditFilters {
    group?: AuditGroup;
    personId?: string;
}

/** The audit log, a page at a time. Not live: its rows are written from other people's requests. It reads again each time it is opened. */
export const useAuditLog = (organizationId: string, filters: AuditFilters) => {
    const client = useLunora();

    return useInfiniteQuery({
        queryFn: async ({ pageParam }: { pageParam: string | null }): Promise<AuditPage> =>
            await client.query(api.organization_security.audit_log.listAuditEvents, { cursor: pageParam, ...filters }),
        initialPageParam: null as string | null,
        getNextPageParam: (last: AuditPage): string | undefined => last.continueCursor ?? undefined,
        // The organization is in the key, so a switch never shows the other's rows.
        queryKey: ["organization-audit-log", organizationId, filters],
        staleTime: 0,
    });
};
