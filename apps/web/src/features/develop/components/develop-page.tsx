"use client";

import { useLingui } from "@lingui/react/macro";
import type { DevelopHost } from "@neore/backend/source-control/develop-hosts";
import { hostFor, hostsOf } from "@neore/backend/source-control/develop-hosts";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import type { KeyboardEvent } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import type { PullRef } from "../lib/queue";
import { keyOf } from "../lib/queue";
import { focusWhenPresent, isNextKey } from "../lib/queue-keys";
import type { DevelopSearch, DevelopTab } from "../lib/search";
import { useDevelopHost } from "../lib/use-develop";
import { useReviewQueue } from "../lib/use-queue";
import { useRequestNoun } from "../lib/use-request-noun";
import type { VisitOrder } from "../lib/visit";
import { listedKeysOf, placeInVisit, visitOf } from "../lib/visit";
import ConnectHostCard from "./connect-host-card";
import DevelopHeader from "./develop-header";
import FailureNotice from "./failure-notice";
import type { HostInfo } from "./host-info";
import PullRequestView from "./pull-request-view";
import { QUEUE_END_TITLE_ID, QueueBar, QueueEnd } from "./queue-bar";
import ReviewQueue, { QUEUE_TITLE_ID } from "./review-queue";
import UnknownServer from "./unknown-server";
import WatchedRepositories from "./watched-repositories";

type Focus = "end" | "pull" | "queue";

const FOCUS_ID: Record<Focus, string> = { end: QUEUE_END_TITLE_ID, pull: "develop-pr-title", queue: QUEUE_TITLE_ID };

/** The pull request on screen as the visit knows it, or a bare reference when the visit has not met it (a link opened before the queue was read). */
const refOf = (selected: { number: number; repository: string }, visit: VisitOrder | null): PullRef => {
    const key = keyOf(selected.repository, selected.number);

    return (
        (visit ?? []).find((entry) => entry.key === key) ?? {
            key,
            number: selected.number,
            repository: selected.repository,
            title: `${selected.repository}#${String(selected.number)}`,
        }
    );
};

/**
 * The queue, or one pull request with the bar that leads on to the next. It owns the page's keys: N is the next pull request, live
 * while focus is inside the page and not in a field or a diff.
 */
const ReviewWorkspace = ({
    address,
    hosts,
    info,
    onSearchChange,
    search,
    selected,
}: {
    address: string | null;
    hosts: ReadonlyArray<DevelopHost<HostInfo>>;
    info: HostInfo;
    onSearchChange: (next: DevelopSearch) => void;
    search: DevelopSearch;
    selected: { number: number; repository: string } | undefined;
}) => {
    const { t } = useLingui();
    const requestNoun = useRequestNoun(info.requestNoun);
    const [ended, setEnded] = useState(false);
    const [seenKey, setSeenKey] = useState<string | undefined>(undefined);
    const [visit, setVisit] = useState<VisitOrder | null>(null);
    const review = useReviewQueue(info, address, selected === undefined && !ended);
    const wanted = useRef<Focus | null>(null);
    const place = address === null ? {} : { host: address };
    const selectedKey = selected === undefined ? undefined : keyOf(selected.repository, selected.number);
    const { queue } = review.queue;

    // The "last one" screen belongs to the moment after the last pull request. A pull request that comes open (browser Back and forward) ends
    // it. It is reset when the open one changes, not while one is open: finishing sets `ended` a render before the address has moved on.
    if (seenKey !== selectedKey) {
        setSeenKey(selectedKey);

        if (selectedKey !== undefined && ended) {
            setEnded(false);
        }
    }

    // The order the person started with holds for the whole visit: taken when one is opened from the list, or, for a link, once the queue is read.
    if (selected === undefined && visit !== null) {
        setVisit(null);
    } else if (selected !== undefined && visit === null && review.settled && queue.some((entry) => entry.key === selectedKey)) {
        setVisit(visitOf(queue));
    }

    // None is taken to have left the lists unless every list was read in full.
    const listed = listedKeysOf(review.reads);
    const visitPlace =
        selected === undefined
            ? undefined
            : placeInVisit({
                  current: selected,
                  listed,
                  live: queue,
                  order: visit ?? [],
                  skipped: new Set(review.queue.skipped.map((entry) => entry.key)),
              });
    const current = selected === undefined ? undefined : refOf(selected, visit);

    const open = (ref: { number: number; repository: string }, keepVisit: boolean): void => {
        if (!keepVisit) {
            setVisit(visitOf(queue));
        }

        wanted.current = "pull";
        setEnded(false);
        onSearchChange({ ...place, number: ref.number, repository: ref.repository });
    };

    const backToList = (): void => {
        wanted.current = "queue";
        setEnded(false);
        onSearchChange({ ...place });
    };

    const goNext = (): void => {
        const next = visitPlace?.next;

        if (next !== undefined) {
            open(next, true);

            return;
        }

        if (visitPlace === undefined || visitPlace.position === null) {
            return;
        }

        wanted.current = "end";
        setEnded(true);
        onSearchChange({ ...place });
    };

    const skipCurrent = (): void => {
        if (current !== undefined) {
            review.skip(current);
        }

        goNext();
    };

    // The lists are kept while a pull request is open: a verdict or a merge made there may have moved things. However the reader comes
    // back to them (the bar, the browser's Back, the last one), they are read again when they are older than a few seconds.
    const refreshLists = useEffectEvent(() => review.refreshIfOld());
    const wasOpen = useRef(selectedKey !== undefined);

    useEffect(() => {
        if (selectedKey === undefined && wasOpen.current) {
            refreshLists();
        }

        wasOpen.current = selectedKey !== undefined;
    }, [selectedKey]);

    useEffect(() => {
        const target = wanted.current;

        if (target === null) {
            return undefined;
        }

        return focusWhenPresent(FOCUS_ID[target], () => {
            wanted.current = null;
        });
    }, [selectedKey, ended]);

    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (!(
            selected !== undefined &&
            visitPlace !== undefined &&
            (visitPlace.next !== undefined || visitPlace.position !== null) &&
            isNextKey(event.nativeEvent)
        )) {
            return;
        }

        event.preventDefault();
        goNext();
    };

    const failed = review.failure;
    let failureText = "";

    if (failed?.kind === "skip") {
        failureText = t`Could not save the skip of "${failed.title}". It stays in the list.`;
    } else if (failed?.kind === "unskip") {
        failureText = t`Could not bring "${failed.title}" back. It stays skipped.`;
    }

    return (
        <div className="flex flex-1 flex-col gap-6 outline-none" onKeyDown={onKeyDown} role="presentation" tabIndex={-1}>
            <p aria-live="polite" className={cn("text-destructive text-sm", failureText === "" && "sr-only")} role="status">
                {failureText}
            </p>
            {selected === undefined ? (
                <div className="mx-auto w-full max-w-[712px] space-y-6">
                    {ended ? (
                        <QueueEnd onBack={backToList} skipped={review.queue.skipped.length} waiting={review.queue.wait.length} />
                    ) : (
                        <ReviewQueue host={info} onStart={(entry) => open(entry, false)} review={review} />
                    )}
                    <WatchedRepositories address={address} hosts={hosts} onSelect={(repo, number) => open({ number, repository: repo }, false)} />
                </div>
            ) : (
                <>
                    <section aria-label={t`Selected ${requestNoun}`} className="min-w-0">
                        <PullRequestView
                            host={info}
                            key={`${selected.repository}#${selected.number}`}
                            number={selected.number}
                            onTabChange={(tab: DevelopTab) => onSearchChange({ ...search, tab })}
                            repository={selected.repository}
                            tab={search.tab}
                        />
                    </section>
                    {visitPlace !== undefined && <QueueBar onBack={backToList} onNext={goNext} onSkip={skipCurrent} place={visitPlace} />}
                </>
            )}
        </div>
    );
};

/**
 * The Develop page: the review queue, or one pull request with the bar at the bottom. What it shows is decided by the host's
 * capability report; it never looks at which host that is. With several hosts connected, a pull request is shown through the one its
 * repository is on, and the lists are of the one picked.
 */
const DevelopPage = ({ onSearchChange, search }: { onSearchChange: (next: DevelopSearch) => void; search: DevelopSearch }) => {
    const { t } = useLingui();
    const hostQuery = useDevelopHost();

    if (hostQuery.isPending) {
        return <Skeleton aria-label={t`Loading the review queue`} className="mx-auto h-40 max-w-7xl" role="status" />;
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

    return (
        // `relative` keeps the page's visually hidden texts inside its scroller: past it they make the app's frame scrollable, and a
        // `scrollIntoView` then moves the frame, which nobody can scroll back.
        <div className={cn("relative mx-auto flex w-full flex-1 flex-col", selected === undefined && "max-w-7xl gap-6")}>
            <div className="space-y-1 has-[button]:mb-4 has-[nav]:mb-4">
                <DevelopHeader
                    current={current}
                    hosts={hosts}
                    isCompact={selected !== undefined}
                    onHostChange={(next) => onSearchChange(next === null ? {} : { host: next })}
                    repository={selected?.repository}
                />
                {selected === undefined && (
                    <p className="text-muted-foreground text-sm">{t`Review what needs you: the description, commits, files, diff and checks of each change, and your own review of it.`}</p>
                )}
            </div>
            {connected ? (
                <ReviewWorkspace
                    address={address}
                    hosts={hosts}
                    info={info}
                    // A pull request comes back to its own host's lists: a change of host starts from the queue.
                    key={address ?? "connector"}
                    onSearchChange={onSearchChange}
                    search={search}
                    selected={selected}
                />
            ) : (
                <ConnectHostCard label={info.label} />
            )}
        </div>
    );
};

export default DevelopPage;
