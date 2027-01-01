import type { MessageDescriptor } from "@lingui/core";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { formatDateTime } from "@neore/ui/utils/locale-format";

import { useStandIn } from "@/features/hiding/lib/hiding";

import type { AuditFilters } from "../hooks/use-audit-log";
import { useAuditLog } from "../hooks/use-audit-log";
import type { AuditEntry } from "../lib/describe-audit";
import { auditDetail, auditLabel, partyName } from "../lib/describe-audit";

const AuditRow = ({ entry }: { entry: AuditEntry }) => {
    const { i18n, t } = useLingui();
    const translate = (descriptor: MessageDescriptor) => i18n._(descriptor);
    const detail = auditDetail(entry, translate);
    const standIn = useStandIn();
    const coverEmail = (email: string) => standIn(email, t`Hidden email address`);
    const actor = partyName(entry.actor, translate, coverEmail);
    const subject = entry.subject && partyName(entry.subject, translate, coverEmail);

    return (
        <li className="flex flex-col gap-0.5 py-2">
            <p className="text-sm font-medium">
                {i18n._(auditLabel(entry.kind))}
                {detail !== undefined && <span className="text-muted-foreground font-normal"> · {detail}</span>}
            </p>
            <p className="text-muted-foreground flex flex-wrap gap-x-2 text-xs">
                <span>{t`By ${actor}`}</span>
                {subject !== undefined && <span>{t`Member: ${subject}`}</span>}
                {entry.invited !== undefined && <span>{t`Invited: ${coverEmail(entry.invited)}`}</span>}
                <time dateTime={new Date(entry.at).toISOString()}>{formatDateTime(entry.at, i18n.locale)}</time>
                {entry.viaSupport === true && <span>{t`Neore support acted for this person`}</span>}
            </p>
        </li>
    );
};

/** The log's entries, newest first. */
const AuditLogList = ({ filters, organizationId }: { filters: AuditFilters; organizationId: string }) => {
    const { t } = useLingui();
    const { data, fetchNextPage, hasNextPage, isError, isFetchingNextPage, isPending, refetch } = useAuditLog(organizationId, filters);

    if (isPending) {
        return (
            <div aria-busy="true" className="flex flex-col gap-2 py-2">
                <Skeleton className="h-10 w-full" />
                <Skeleton className="h-10 w-full" />
            </div>
        );
    }

    if (isError && data === undefined) {
        return (
            <div className="flex items-center gap-3 py-2" role="alert">
                <p className="text-muted-foreground text-sm">{t`The audit log could not be loaded.`}</p>
                <Button onClick={async () => await refetch()} size="sm" variant="outline">
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    const entries = data.pages.flatMap(({ page }) => page);

    if (entries.length === 0) {
        return <p className="text-muted-foreground py-2 text-sm">{t`Nothing recorded yet.`}</p>;
    }

    return (
        <div className="flex flex-col gap-2">
            <ul className="divide-y">
                {entries.map((entry) => (
                    <AuditRow entry={entry} key={entry.id} />
                ))}
            </ul>
            {hasNextPage && (
                <Button className="self-start" disabled={isFetchingNextPage} onClick={async () => await fetchNextPage()} size="sm" variant="outline">
                    {t`Show older events`}
                </Button>
            )}
        </div>
    );
};

export default AuditLogList;
