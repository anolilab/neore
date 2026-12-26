"use client";

import { useLingui } from "@lingui/react/macro";
import { hostFor, hostsOf } from "@neore/backend/source-control/develop-hosts";
import type { InboxSection } from "@neore/backend/source-control/types";
import { Skeleton } from "@neore/ui/components/skeleton";

import type { DevelopSearch, DevelopTab } from "../lib/search";
import { useDevelopHost } from "../lib/use-develop";
import { useRequestNoun } from "../lib/use-request-noun";
import ConnectHostCard from "./connect-host-card";
import DevelopHeader from "./develop-header";
import FailureNotice from "./failure-notice";
import InboxList, { availableSections } from "./inbox-list";
import PullRequestView from "./pull-request-view";
import UnknownServer from "./unknown-server";
import WatchedRepositories from "./watched-repositories";

/**
 * The Develop page: the inbox on the left, one pull request on the right. What it shows is
 * decided by the host's capability report; it never looks at which host that is. With several hosts connected, a pull request is
 * shown through the one its repository is on, and the lists are of the one picked.
 */
const DevelopPage = ({ onSearchChange, search }: { onSearchChange: (next: DevelopSearch) => void; search: DevelopSearch }) => {
    const { t } = useLingui();
    const hostQuery = useDevelopHost();
    const requestNoun = useRequestNoun(
        (hostQuery.data && hostFor(hostsOf(hostQuery.data), search.repository, search.host)?.host.requestNoun) ?? "pull request",
    );

    if (hostQuery.isPending) {
        return <Skeleton aria-label={t`Loading`} className="mx-auto h-40 max-w-7xl" role="status" />;
    }

    if (hostQuery.isError) {
        return <FailureNotice label={t`The host`} status="host_error" />;
    }

    const hosts = hostsOf(hostQuery.data);
    const selected = search.repository !== undefined && search.number !== undefined ? { number: search.number, repository: search.repository } : undefined;
    const current = hostFor(hosts, selected?.repository, search.host);

    if (current === undefined) {
        return <UnknownServer address={search.repository ?? search.host ?? ""} onBack={() => onSearchChange({})} />;
    }

    const { address, connected, host: info } = current;
    const sections = availableSections(info);
    const section: InboxSection | undefined = search.section !== undefined && sections.includes(search.section) ? search.section : sections[0];
    // What stays in the page's address whatever is picked: which host the lists are of.
    const place = address === null ? {} : { host: address };

    return (
        // `relative` keeps the page's visually hidden texts inside its scroller: past it they make the app's frame scrollable, and a
        // `scrollIntoView` then moves the frame, which nobody can scroll back.
        <div className="relative mx-auto max-w-7xl space-y-6">
            <div className="space-y-1">
                <DevelopHeader
                    current={current}
                    hosts={hosts}
                    onHostChange={(next) => onSearchChange({ ...(next !== null && { host: next }), section: search.section })}
                    repository={selected?.repository}
                />
                <p className="text-muted-foreground text-sm">{t`Review what needs you: the description, commits, files, diff and checks of each change, and your own review of it.`}</p>
            </div>
            {connected ? (
                <div className="flex flex-col gap-6 lg:flex-row">
                    <section aria-label={t`Inbox`} className="lg:w-96 lg:shrink-0">
                        <InboxList
                            address={address}
                            host={info}
                            onSectionChange={(next) => onSearchChange({ ...search, section: next })}
                            onSelect={(repo, number) => onSearchChange({ ...place, number, repository: repo, section })}
                            section={section}
                            selected={selected}
                        />
                        <div className="mt-6">
                            <WatchedRepositories
                                address={address}
                                hosts={hosts}
                                onSelect={(repo, number) => onSearchChange({ ...place, number, repository: repo, section })}
                            />
                        </div>
                    </section>
                    <section aria-label={t`Selected ${requestNoun}`} className="min-w-0 flex-1">
                        {selected ? (
                            <PullRequestView
                                host={info}
                                key={`${selected.repository}#${selected.number}`}
                                number={selected.number}
                                onTabChange={(tab: DevelopTab) => onSearchChange({ ...search, tab })}
                                repository={selected.repository}
                                tab={search.tab}
                            />
                        ) : (
                            <p className="text-muted-foreground text-sm">{t`Pick one from the inbox to read it.`}</p>
                        )}
                    </section>
                </div>
            ) : (
                <ConnectHostCard label={info.label} />
            )}
        </div>
    );
};

export default DevelopPage;
