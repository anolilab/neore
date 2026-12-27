"use client";

import { useLingui } from "@lingui/react/macro";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { DevelopHost } from "@neore/backend/source-control/develop-hosts";
import { hostFor, hostsOf } from "@neore/backend/source-control/develop-hosts";
import type { IssueFilter } from "@neore/backend/source-control/issue-types";
import { Button } from "@neore/ui/components/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@neore/ui/components/empty";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { ArrowLeftIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import type { IssuesSearch } from "../lib/issues-search";
import { withoutFilters } from "../lib/issues-search";
import { useDevelopHost } from "../lib/use-develop";
import { issueRows, useIssueKeys } from "../lib/use-issue-keys";
import { issueFailure, useIssueList, useIssueRepositories } from "../lib/use-issues";
import { useRequestNoun } from "../lib/use-request-noun";
import ConnectHostCard from "./connect-host-card";
import DevelopHeader from "./develop-header";
import FailureNotice from "./failure-notice";
import type { HostInfo } from "./host-info";
import IssueFilters from "./issue-filters";
import IssueList from "./issue-list";
import IssueView from "./issue-view";
import UnknownServer from "./unknown-server";

/** Repositories offered before one is picked; the picker above holds the rest. */
const OFFERED_REPOSITORIES = 8;

type OnSearchChange = (next: IssuesSearch, options?: { replace?: boolean }) => void;

/** No repository yet: the ones worked on last are one press away. */
const PickRepo = ({ address, hostLabel, onPick }: { address: string | null; hostLabel: string; onPick: (repo: string) => void }) => {
    const { t } = useLingui();
    const repositories = useIssueRepositories(true, address);
    const offered = (repositories.data?.repositories ?? []).slice(0, OFFERED_REPOSITORIES);

    if (repositories.isPending) {
        return <Skeleton aria-label={t`Loading`} className="h-40 w-full max-w-md" role="status" />;
    }

    if (repositories.isError) {
        return <FailureNotice label={hostLabel} {...issueFailure(repositories.error)} />;
    }

    if (offered.length === 0) {
        return (
            <Empty className="flex-none">
                <EmptyHeader>
                    <EmptyTitle>{t`No repository to show`}</EmptyTitle>
                    <EmptyDescription>
                        {address === null
                            ? t`Your ${hostLabel} account has no repository with issues that this connection can see. A public one works too: type it above as owner/name.`
                            : t`Your ${hostLabel} account has no repository with issues that this connection can see. A public one works too: type it above as ${address}/group/name.`}
                    </EmptyDescription>
                </EmptyHeader>
            </Empty>
        );
    }

    return (
        <section aria-labelledby="develop-pick-repository" className="max-w-md space-y-2">
            <h2 className="text-sm font-semibold" id="develop-pick-repository">{t`Pick a repository`}</h2>
            <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                {offered.map((repo) => (
                    <li key={repo}>
                        <button
                            className="hover:bg-muted/50 focus-visible:ring-ring w-full truncate px-4 py-2.5 text-left text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset"
                            onClick={() => onPick(repo)}
                            type="button"
                        >
                            {repo}
                        </button>
                    </li>
                ))}
            </ul>
        </section>
    );
};

/**
 * The list, which has the page to itself until an issue is opened. On a wide screen the two then sit side by side and scroll by
 * themselves; on a narrow one the issue lies over the list. The list stays mounted either way, so its place is there to come
 * back to.
 */
const Issues = ({
    current,
    hosts,
    onSearchChange,
    search,
}: {
    current: DevelopHost<HostInfo>;
    hosts: ReadonlyArray<DevelopHost<HostInfo>>;
    onSearchChange: OnSearchChange;
    search: IssuesSearch;
}) => {
    const { t } = useLingui();
    const { address, host } = current;
    const place = address === null ? {} : { host: address };
    const rootRef = useRef<HTMLDivElement>(null);
    const listRef = useRef<HTMLElement>(null);
    const detailRef = useRef<HTMLElement>(null);
    const shown = useRef({ number: search.number, repository: search.repository });
    const { assignee, author, labels, number, q, repository, state } = search;
    const filter = useMemo<IssueFilter | undefined>(
        () => (repository === undefined ? undefined : { assignee, author, labels: labels ?? [], repository, state: state ?? "open", text: q }),
        [assignee, author, labels, q, repository, state],
    );
    const issues = useIssueList(filter);
    const requestNoun = useRequestNoun(host.requestNoun);
    const isOpen = repository !== undefined && number !== undefined;

    const close = useCallback(() => onSearchChange({ ...search, number: undefined }), [onSearchChange, search]);

    useIssueKeys(rootRef, isOpen ? close : undefined);

    // Focus follows what is shown: into the issue that was opened, and back to its row when it is closed, by key, button or Back.
    useEffect(() => {
        const previous = shown.current;

        shown.current = { number, repository };

        // Another repository closes the open issue too, but the person is in its picker and stays there.
        if (previous.number === number || previous.repository !== repository) {
            return;
        }

        const row = issueRows(rootRef.current).find((candidate) => candidate.dataset.issueNumber === String(number ?? previous.number));

        if (number === undefined) {
            (row ?? listRef.current)?.focus();
        } else {
            // Beside an open issue the rows are laid out again, so its own may have moved out of sight.
            row?.scrollIntoView({ block: "nearest" });
            detailRef.current?.focus({ preventScroll: true });
        }
    }, [number, repository]);

    // The page's keys live where focus is. When nothing holds it (the page just opened, or the button pressed went away with what
    // it did) it goes to what is shown, never away from a control the person is in.
    useEffect(() => {
        if (document.activeElement === document.body) {
            // Not shown: the frame a focused area gets is for a person who moved there with the keyboard.
            (isOpen ? detailRef : listRef).current?.focus({ focusVisible: false, preventScroll: true });
        }
    }, [filter, isOpen, issues.hasNextPage, issues.isError, issues.isPending]);

    return (
        <div className="relative h-full" ref={rootRef}>
            <div className={cn("h-full overflow-y-auto p-4 md:p-6 lg:overflow-hidden", isOpen && "invisible lg:visible")}>
                <div className="mx-auto flex max-w-7xl flex-col gap-4 lg:h-full">
                    <DevelopHeader
                        current={current}
                        hosts={hosts}
                        onHostChange={(next) => onSearchChange(next === null ? {} : { host: next })}
                        repository={repository}
                    />
                    <IssueFilters
                        address={address}
                        onArrowDown={() => issueRows(rootRef.current)[0]?.focus()}
                        onSearchChange={onSearchChange}
                        search={search}
                    />
                    {repository === undefined ? (
                        <PickRepo address={address} hostLabel={host.label} onPick={(repo) => onSearchChange({ ...place, repository: repo })} />
                    ) : (
                        <div className="lg:flex lg:min-h-0 lg:flex-1 lg:gap-6">
                            <section
                                aria-label={t`Issues`}
                                className={cn(
                                    "outline-none lg:min-w-0 lg:overflow-y-auto lg:overscroll-contain lg:pr-1 lg:pb-2",
                                    isOpen ? "lg:w-[26rem] lg:shrink-0" : "lg:flex-1",
                                )}
                                data-focus-area="issues"
                                ref={listRef}
                                tabIndex={-1}
                            >
                                <IssueList
                                    hostLabel={host.label}
                                    issues={issues}
                                    onClearFilters={() => onSearchChange(withoutFilters(search))}
                                    search={search}
                                />
                            </section>
                            {isOpen && (
                                <section
                                    aria-label={t`Selected issue`}
                                    className="bg-surface-main visible absolute inset-0 space-y-4 overflow-y-auto p-4 outline-none md:p-6 lg:static lg:min-w-0 lg:flex-1 lg:overscroll-contain lg:bg-transparent lg:p-0 lg:pr-1 lg:pb-2"
                                    data-focus-area="issue"
                                    ref={detailRef}
                                    tabIndex={-1}
                                >
                                    {/* On a wide screen the list is still there; this gives it the whole width back. */}
                                    <Button onClick={close} size="sm" variant="outline">
                                        <ArrowLeftIcon aria-hidden />
                                        {t`Back to the list`}
                                    </Button>
                                    <IssueView
                                        address={{ number, repository }}
                                        hostLabel={host.label}
                                        key={`${repository}#${number}`}
                                        requestNoun={requestNoun}
                                    />
                                </section>
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

/** The Issues page of Develop: a repository's issues, filtered, and one of them to read. The address holds all of it. */
const IssuesPage = ({ onSearchChange, search }: { onSearchChange: OnSearchChange; search: IssuesSearch }) => {
    const { t } = useLingui();
    const hostQuery = useDevelopHost();

    if (hostQuery.isPending) {
        return (
            <div className="p-4 md:p-6">
                <Skeleton aria-label={t`Loading`} className="mx-auto h-40 max-w-7xl" role="status" />
            </div>
        );
    }

    if (hostQuery.isError) {
        return (
            <div className="p-4 md:p-6">
                <FailureNotice label={t`The host`} status="host_error" />
            </div>
        );
    }

    const hosts = hostsOf(hostQuery.data);
    const current = hostFor(hosts, search.repository, search.host);

    if (current === undefined) {
        return <UnknownServer address={search.repository ?? search.host ?? ""} onBack={() => onSearchChange({})} />;
    }

    const { connected, host } = current;

    if (connected && isHostCapabilityAvailable(host.capabilities, "issues.read")) {
        return <Issues current={current} hosts={hosts} onSearchChange={onSearchChange} search={search} />;
    }

    return (
        <div className="h-full overflow-y-auto p-4 md:p-6">
            <div className="mx-auto max-w-7xl space-y-6">
                <DevelopHeader current={current} hosts={hosts} onHostChange={(next) => onSearchChange(next === null ? {} : { host: next })} />
                {connected ? (
                    <p className="text-muted-foreground text-sm">{t`This host does not offer issues yet.`}</p>
                ) : (
                    <ConnectHostCard description={t`Connect your ${host.label} account to browse the issues of your repositories.`} label={host.label} />
                )}
            </div>
        </div>
    );
};

export default IssuesPage;
