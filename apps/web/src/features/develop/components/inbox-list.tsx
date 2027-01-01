"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityKey } from "@neore/backend/source-control/capabilities";
import { hostCapabilityOf, isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { InboxSection } from "@neore/backend/source-control/types";
import { INBOX_SECTIONS } from "@neore/backend/source-control/types";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { useInbox } from "../lib/use-develop";
import FailureNotice from "./failure-notice";
import type { HostInfo } from "./host-info";

const SECTION_CAPABILITY: Record<InboxSection, HostCapabilityKey> = {
    drafts: "inbox.drafts",
    mine: "inbox.mine",
    needsMyReview: "inbox.needsMyReview",
    readyToMerge: "inbox.readyToMerge",
};

/** The sections this host can list, in display order. */
export const availableSections = (host: Pick<HostInfo, "capabilities">): InboxSection[] =>
    INBOX_SECTIONS.filter((section) => isHostCapabilityAvailable(host.capabilities, SECTION_CAPABILITY[section]));

const InboxList = ({
    address,
    host,
    onSectionChange,
    onSelect,
    section,
    selected,
}: {
    /** The server the list is of, `null` for the connector's host. */
    address: string | null;
    host: HostInfo;
    onSectionChange: (section: InboxSection) => void;
    onSelect: (repo: string, number: number) => void;
    section: InboxSection | undefined;
    selected: { number: number; repository: string } | undefined;
}) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();
    const inbox = useInbox(section, address);

    if (section === undefined) {
        return <p className="text-muted-foreground text-sm">{t`This host does not offer an inbox yet.`}</p>;
    }

    const sections = availableSections(host);
    const labels: Record<InboxSection, string> = {
        drafts: t`Drafts`,
        mine: t`Mine`,
        needsMyReview: t`Needs my review`,
        readyToMerge: t`Ready to merge`,
    };
    const approximations: Partial<Record<InboxSection, string>> = {
        readyToMerge: t`Approved and not a draft. Branch protection is not checked.`,
    };
    const capability = hostCapabilityOf(host.capabilities, SECTION_CAPABILITY[section]);
    // A section the host only approximates says how, in words the client translates; the driver's own note is English.
    const approximated = capability.supported && capability.degradation !== "none";
    const note = approximated ? approximations[section] : undefined;
    const pages = inbox.data?.pages ?? [];
    const failure = pages.find((page) => page.status !== "ok");
    // Search is sorted by update time, so a request touched between two page loads shows on both: keep its first place.
    const items = [
        ...new Map(pages.flatMap((page) => (page.status === "ok" ? page.items : [])).map((item) => [`${item.repository}#${item.number}`, item])).values(),
    ];

    return (
        <div className="space-y-3">
            <div aria-label={t`Inbox sections`} className="surface-well flex flex-wrap gap-0.5 rounded-lg p-0.5" role="group">
                {sections.map((candidate) => (
                    <Button
                        aria-pressed={candidate === section}
                        className={cn(candidate === section && "bg-surface-row-active hover:bg-surface-row-active")}
                        key={candidate}
                        onClick={() => onSectionChange(candidate)}
                        size="sm"
                        variant="ghost"
                    >
                        {labels[candidate]}
                    </Button>
                ))}
            </div>
            {note && <p className="text-muted-foreground text-xs">{note}</p>}
            {inbox.isPending && (
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- a loading placeholder: it is there from the first render and leaves with the data, so there is no text added to a region that was already on the page
                <div aria-label={t`Loading`} className="space-y-2" role="status">
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                </div>
            )}
            {inbox.isError && <FailureNotice label={host.label} status="host_error" />}
            {failure && <FailureNotice label={host.label} status={failure.status} />}
            {!failure && inbox.data && items.length === 0 && <p className="text-muted-foreground text-sm">{t`Nothing here.`}</p>}
            {items.length > 0 && (
                <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                    {items.map((item) => {
                        const isCurrent = selected?.repository === item.repository && selected?.number === item.number;

                        return (
                            <li key={`${item.repository}#${item.number}`}>
                                <button
                                    aria-current={isCurrent ? "true" : undefined}
                                    className={cn(
                                        "focus-visible:ring-ring w-full space-y-1 px-4 py-2.5 text-left outline-none focus-visible:ring-2",
                                        isCurrent ? "surface-well" : "hover:bg-muted/50",
                                    )}
                                    onClick={() => onSelect(item.repository, item.number)}
                                    type="button"
                                >
                                    <span className="block truncate text-sm font-medium">{item.title}</span>
                                    <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                                        <span>
                                            {item.repository}#{item.number}
                                        </span>
                                        <span>{shownLogin(item.authorLogin)}</span>
                                        <time dateTime={new Date(item.updatedAt).toISOString()}>{new Date(item.updatedAt).toLocaleDateString()}</time>
                                        {item.draft && <Badge variant="secondary">{t`Draft`}</Badge>}
                                    </span>
                                </button>
                            </li>
                        );
                    })}
                </ul>
            )}
            {inbox.hasNextPage && (
                <Button disabled={inbox.isFetchingNextPage} onClick={() => inbox.fetchNextPage()} variant="outline">
                    {t`Load more`}
                </Button>
            )}
        </div>
    );
};

export default InboxList;
