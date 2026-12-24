import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { formatDateTime } from "@neore/ui/utils/locale-format";

import type { SharingHistoryFilters, SharingHistoryScope } from "../hooks/use-sharing-history";
import { useSharingHistory } from "../hooks/use-sharing-history";
import type { SharingHistoryEvent } from "../lib/describe-event";
import { actorLine, eventLabel, itemLine, levelChange, subjectLine } from "../lib/describe-event";

const HistoryRow = ({ event, showItem }: { event: SharingHistoryEvent; showItem: boolean }) => {
    const { i18n, t } = useLingui();
    const change = levelChange(event, (descriptor) => i18n._(descriptor));

    return (
        <li className="flex flex-col gap-0.5 py-2">
            <p className="text-sm font-medium">
                {i18n._(eventLabel(event.kind))}
                {change !== undefined && <span className="text-muted-foreground font-normal"> · {change}</span>}
            </p>
            {showItem && <p className="truncate text-sm">{i18n._(itemLine(event))}</p>}
            <p className="text-muted-foreground flex flex-wrap gap-x-2 text-xs">
                <span>{i18n._(actorLine(event.actor))}</span>
                {event.subject !== undefined && <span>{i18n._(subjectLine(event.subject))}</span>}
                <time dateTime={new Date(event.at).toISOString()}>{formatDateTime(event.at, i18n.locale)}</time>
                {event.viaAdmin === true && <span>{t`An administrator acted for this person`}</span>}
            </p>
        </li>
    );
};

/** One view's events, newest first. `showItem` is off where every row is about the same chat. */
const HistoryList = ({ filters, scope, showItem = true }: { filters?: SharingHistoryFilters; scope: SharingHistoryScope; showItem?: boolean }) => {
    const { t } = useLingui();
    const { data, fetchNextPage, hasNextPage, isError, isFetchingNextPage, isPending, refetch } = useSharingHistory(scope, filters);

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
                <p className="text-muted-foreground text-sm">{t`The sharing history could not be loaded.`}</p>
                <Button onClick={async () => await refetch()} size="sm" variant="outline">
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    const events = data.pages.flatMap((page: { page: SharingHistoryEvent[] }) => page.page);

    if (events.length === 0) {
        return <p className="text-muted-foreground py-2 text-sm">{t`No sharing events.`}</p>;
    }

    return (
        <div className="flex flex-col gap-2">
            <ul className="divide-y">
                {events.map((event) => (
                    <HistoryRow event={event} key={event.id} showItem={showItem} />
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

export default HistoryList;
