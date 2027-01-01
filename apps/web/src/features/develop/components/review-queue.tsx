"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { hostCapabilityOf } from "@neore/backend/source-control/capabilities";
import type { InboxSection } from "@neore/backend/source-control/types";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import {
    ArrowsClockwiseIcon,
    CheckCircleIcon,
    CircleDashedIcon,
    ClockIcon,
    GitCommitIcon,
    GitMergeIcon,
    PencilSimpleIcon,
    WarningCircleIcon,
    XCircleIcon,
} from "@phosphor-icons/react";
import type { ComponentType } from "react";
import { useRef, useState } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import type { QueueEntry, Reason, ReasonKind, WhyFirst } from "../lib/queue";
import { ageOf, keyOf, SECTION_CAPABILITY } from "../lib/queue";
import type { ReviewQueue as ReviewQueueState } from "../lib/use-queue";
import { useRequestWords } from "../lib/use-request-noun";
import FailureNotice from "./failure-notice";
import type { HostInfo } from "./host-info";

export const QUEUE_TITLE_ID = "review-queue-title";

const ICONS: Record<ReasonKind, ComponentType<{ "aria-hidden"?: boolean; className?: string }>> = {
    approvedClear: CheckCircleIcon,
    approvedUnknown: CheckCircleIcon,
    asked: ClockIcon,
    changesAsked: WarningCircleIcon,
    clear: CheckCircleIcon,
    conflicts: GitMergeIcon,
    draft: PencilSimpleIcon,
    failing: XCircleIcon,
    newCommits: GitCommitIcon,
    ownOpen: CircleDashedIcon,
    waited: ClockIcon,
};

/** The colour goes with the words beside it, and never says more: what is not known stays grey. */
const COLOURS: Record<ReasonKind, string> = {
    approvedClear: "text-success-foreground",
    approvedUnknown: "text-muted-foreground",
    asked: "text-warning-foreground",
    changesAsked: "text-warning-foreground",
    clear: "text-success-foreground",
    conflicts: "text-destructive",
    draft: "text-muted-foreground",
    failing: "text-destructive",
    newCommits: "text-warning-foreground",
    ownOpen: "text-muted-foreground",
    waited: "text-warning-foreground",
};

/** The reason as a sentence, with the age in words. */
const useReasonText = (): ((entry: QueueEntry) => string) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();

    const age = (ms: number | undefined): string => {
        const { count, unit } = ageOf(ms ?? 0);

        if (unit === "days") {
            return t({ message: plural(count, { one: "# day", other: "# days" }) });
        }

        return count === 0 ? t`less than an hour` : t({ message: plural(count, { one: "# hour", other: "# hours" }) });
    };

    return (entry) => {
        const authorLogin = shownLogin(entry.authorLogin);
        const { kind, ms }: Reason = entry.reason;
        const words: Record<ReasonKind, string> = {
            approvedClear: t`Yours: approved, nothing in the way`,
            approvedUnknown: t`Yours: approved. Whether anything is in the way is not known`,
            asked: t`${authorLogin} asks for your review, open for ${age(ms)}`,
            changesAsked: t`Yours: changes were asked for`,
            clear: t`Yours: nothing is in the way`,
            conflicts: t`Yours: conflicts with its base branch`,
            draft: t`Yours: a draft`,
            failing: t`Yours: checks fail`,
            newCommits: t`New commits since you asked for changes`,
            ownOpen: t`Yours, open for ${age(ms)}`,
            waited: t`${authorLogin} has waited ${age(ms)} for your review`,
        };

        return words[kind];
    };
};

const Meta = ({ entry }: { entry: QueueEntry }) => {
    const shownLogin = useShownLogin();

    return (
        <>
            <span className="font-mono">
                {entry.repository}#{entry.number}
            </span>
            <span aria-hidden> · </span>
            <span>{shownLogin(entry.authorLogin)}</span>
            {entry.files !== null && (
                <>
                    <span aria-hidden> · </span>
                    <span>
                        <Plural one="# file" other="# files" value={entry.files} />
                    </span>
                </>
            )}
        </>
    );
};

const Row = ({ entry, onOpen, reasonText }: { entry: QueueEntry; onOpen: (entry: QueueEntry) => void; reasonText: (entry: QueueEntry) => string }) => {
    const Icon = ICONS[entry.reason.kind];

    return (
        <li>
            <button
                className="hover:bg-muted/50 focus-visible:ring-ring flex min-h-11 w-full items-start gap-3 px-4 py-2.5 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset"
                onClick={() => onOpen(entry)}
                type="button"
            >
                <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", COLOURS[entry.reason.kind])} />
                <span className="min-w-0 space-y-0.5">
                    <span className="block text-sm font-medium break-words">{entry.title}</span>
                    <span className="text-foreground block text-sm">{reasonText(entry)}</span>
                    <span className="text-muted-foreground block text-xs break-all">
                        <Meta entry={entry} />
                    </span>
                </span>
            </button>
        </li>
    );
};

const useWhyText = (): Record<WhyFirst, string> => {
    const { t } = useLingui();

    return {
        approved: t`First because it is approved.`,
        clear: t`First because nothing is in its way.`,
        kept: t`Kept first, as it was when the list opened.`,
        movable: t`First because nobody waits for your review and you can move it.`,
        openLongest: t`First because it has been open the longest.`,
        waitedLongest: t`First because others wait for it the longest.`,
    };
};

const Toggle = ({ expanded, onToggle, target }: { expanded: boolean; onToggle: () => void; target: string }) => {
    const { t } = useLingui();

    return (
        <Button
            aria-controls={target}
            aria-expanded={expanded}
            className="h-auto min-h-0 p-0 max-md:min-h-11"
            onClick={onToggle}
            size="sm"
            type="button"
            variant="link"
        >
            {expanded ? t`Hide them` : t`Show them`}
        </Button>
    );
};

/**
 * The list of pull requests as one queue: the one to start with as a card, then the rest in order, those that wait for others, and
 * those put back until tomorrow. Everything the host lists stays reachable: each list has its own "Load more".
 */
const ReviewQueue = ({ host, onStart, review }: { host: HostInfo; onStart: (entry: QueueEntry) => void; review: ReviewQueueState }) => {
    const { t, i18n } = useLingui();
    const { requestNoun, requestNouns, requestTitles } = useRequestWords(host.requestNoun);
    const reasonText = useReasonText();
    const why = useWhyText();
    const [showWait, setShowWait] = useState(false);
    const [showSkipped, setShowSkipped] = useState(false);
    const [showUnknown, setShowUnknown] = useState(false);
    const heading = useRef<HTMLHeadingElement>(null);
    const { facts, queue, reads, settled } = review;
    const labels: Record<InboxSection, string> = {
        drafts: t`Drafts`,
        mine: t`Mine`,
        needsMyReview: t`Needs my review`,
        readyToMerge: t`Ready to merge`,
    };
    const offered = reads.filter((read) => read.status !== "off");
    const failed = offered.filter((read) => read.status === "failed");
    const [first, ...then] = queue.queue;
    const FirstIcon = ICONS[first?.reason.kind ?? "ownOpen"];
    const lists = new Intl.ListFormat(i18n.locale, { style: "long", type: "conjunction" });
    const looked = lists.format(offered.map((read) => labels[read.section]));
    const unread = lists.format(failed.map((read) => labels[read.section]));
    const more = reads.filter((read) => read.hasNext);
    const partial = offered.filter((read) => read.status === "ok" && !read.hasNext && read.total > read.items.length);
    // How many the lists hold so far, once each: what "only the first" means when there are pages left.
    const lookedAt = new Set(offered.flatMap((read) => read.items.map((item) => keyOf(item.repository, item.number)))).size;
    const unknownCount = queue.unknown.length;
    const factsWords = {
        failed: t`What your ${requestNouns} wait for could not be read.`,
        loading: t`Reading what your ${requestNouns} wait for…`,
        none: t`${host.label} does not say what your ${requestNouns} wait for.`,
        ok: t`What some of your ${requestNouns} wait for is not known.`,
    } satisfies Record<typeof facts.status, string>;
    const approximated = (() => {
        const capability = hostCapabilityOf(host.capabilities, SECTION_CAPABILITY.readyToMerge);

        return capability.supported && capability.degradation !== "none";
    })();
    const skippedCount = queue.skipped.length;
    const waitCount = queue.wait.length;

    return (
        <section aria-labelledby={QUEUE_TITLE_ID} className="ph-no-capture space-y-4">
            <div className="flex items-center justify-between gap-2">
                <h2 className="text-lg font-semibold outline-none" id={QUEUE_TITLE_ID} ref={heading} tabIndex={-1}>
                    {requestTitles}
                </h2>
                <Button
                    aria-label={t`Read the lists again`}
                    className="pointer-coarse:size-11"
                    disabled={reads.some((read) => read.isFetching)}
                    focusableWhenDisabled
                    onClick={review.refresh}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                >
                    <ArrowsClockwiseIcon aria-hidden />
                </Button>
            </div>
            {failed.length > 0 && (
                <div className="space-y-2">
                    <FailureNotice label={host.label} status={failed[0]?.failure ?? "host_error"} />
                    <div className="flex flex-wrap items-center gap-3 text-sm">
                        <span>{t`Not read: ${unread}. What waits for you there is missing below.`}</span>
                        <Button
                            className="max-md:h-11"
                            onClick={() => {
                                for (const read of failed) {
                                    read.retry();
                                }
                            }}
                            size="sm"
                            type="button"
                            variant="outline"
                        >
                            {t`Try again`}
                        </Button>
                    </div>
                </div>
            )}
            {facts.status === "failed" && (
                <div className="flex flex-wrap items-center gap-3 text-sm">
                    <span>{t`Could not read what your ${requestNouns} wait for. They are listed without it.`}</span>
                    <Button className="max-md:h-11" onClick={facts.retry} size="sm" type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {!settled && first === undefined && (
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- a loading placeholder: it is there from the first render and leaves with the data
                <div aria-label={t`Loading ${requestNouns}`} className="space-y-2" role="status">
                    <Skeleton className="h-40 w-full" />
                    <Skeleton className="h-14 w-full" />
                    <Skeleton className="h-14 w-full" />
                </div>
            )}
            {first !== undefined && (
                <div className="surface-raised space-y-3 rounded-xl p-5">
                    <p className="flex items-start gap-2 text-sm">
                        <FirstIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0", COLOURS[first.reason.kind])} />
                        <span>{reasonText(first)}</span>
                    </p>
                    <h3 className="text-xl font-semibold break-words">{first.title}</h3>
                    <p className="text-muted-foreground text-sm break-all">
                        <Meta entry={first} />
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                        <Button className="max-md:h-11" onClick={() => onStart(first)} size="lg" type="button">
                            {t`Start with this one`}
                        </Button>
                        <Button className="max-md:h-11" onClick={() => review.skip(first)} size="lg" type="button" variant="ghost">
                            {t`Skip until tomorrow`}
                        </Button>
                    </div>
                    {queue.why !== null && <p className="text-muted-foreground text-xs">{why[queue.why]}</p>}
                </div>
            )}
            {then.length > 0 && (
                <div className="space-y-2">
                    <h3 className="text-sm font-semibold">
                        {t`Then`} <span className="text-muted-foreground font-normal">{then.length}</span>
                    </h3>
                    <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                        {then.map((entry) => (
                            <Row entry={entry} key={entry.key} onOpen={onStart} reasonText={reasonText} />
                        ))}
                    </ul>
                </div>
            )}
            {settled && first === undefined && failed.length === 0 && (
                <div className="surface-raised space-y-1 rounded-xl p-5">
                    {more.length > 0 && (
                        <>
                            <h3 className="text-sm font-medium">{t`Nothing waits for you among the first ${lookedAt}`}</h3>
                            <p className="text-muted-foreground text-sm">
                                {t({
                                    message: plural(lookedAt, {
                                        one: `Only the first ${requestNoun} was looked at. Load more to see the rest.`,
                                        other: `Only the first # ${requestNouns} were looked at. Load more to see the rest.`,
                                    }),
                                })}
                            </p>
                        </>
                    )}
                    {more.length === 0 && unknownCount > 0 && (
                        <>
                            <h3 className="text-sm font-medium">{t`Not known whether something waits for you`}</h3>
                            <p className="text-muted-foreground text-sm">{factsWords[facts.status]}</p>
                        </>
                    )}
                    {more.length === 0 && unknownCount === 0 && (
                        <>
                            <h3 className="text-sm font-medium">{t`Nothing waits for you`}</h3>
                            <p className="text-muted-foreground text-sm">
                                {waitCount > 0 && (
                                    <>
                                        <Plural one="# waits for others." other="# wait for others." value={waitCount} />{" "}
                                    </>
                                )}
                                {t`Looked at: ${looked}.`}
                            </p>
                        </>
                    )}
                </div>
            )}
            {unknownCount > 0 && (
                <div className="space-y-2">
                    <p className="text-muted-foreground text-sm">
                        {t`Yours, and what they wait for is not known`} <span className="font-normal">{unknownCount}</span>{" "}
                        <Toggle expanded={showUnknown} onToggle={() => setShowUnknown((current) => !current)} target="queue-unknown" />
                    </p>
                    {showUnknown && (
                        <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl" id="queue-unknown">
                            {queue.unknown.map((entry) => (
                                <Row entry={entry} key={entry.key} onOpen={onStart} reasonText={reasonText} />
                            ))}
                        </ul>
                    )}
                </div>
            )}
            {waitCount > 0 && (
                <div className="space-y-2">
                    <p className="text-muted-foreground text-sm">
                        {first === undefined ? (
                            t`The ones that wait for others:`
                        ) : (
                            <Plural one="# more waits for others." other="# more wait for others." value={waitCount} />
                        )}{" "}
                        <Toggle expanded={showWait} onToggle={() => setShowWait((current) => !current)} target="queue-wait" />
                    </p>
                    {showWait && (
                        <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl" id="queue-wait">
                            {queue.wait.map((entry) => (
                                <Row entry={entry} key={entry.key} onOpen={onStart} reasonText={reasonText} />
                            ))}
                        </ul>
                    )}
                </div>
            )}
            {skippedCount > 0 && (
                <div className="space-y-2">
                    <p className="text-muted-foreground text-sm">
                        <Plural one="# is skipped until tomorrow." other="# are skipped until tomorrow." value={skippedCount} />{" "}
                        <Toggle expanded={showSkipped} onToggle={() => setShowSkipped((current) => !current)} target="queue-skipped" />
                    </p>
                    {showSkipped && (
                        <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl" id="queue-skipped">
                            {queue.skipped.map((entry) => (
                                <li className="flex items-center gap-3 px-4 py-2.5" key={entry.key}>
                                    <span className="min-w-0 flex-1 space-y-0.5">
                                        <span className="block text-sm font-medium break-words">{entry.title}</span>
                                        <span className="text-muted-foreground block text-xs break-all">
                                            <Meta entry={entry} />
                                        </span>
                                    </span>
                                    <Button
                                        aria-label={t`Bring back: ${entry.title}`}
                                        className="max-md:h-11"
                                        onClick={() => {
                                            void review.unskip(entry);
                                            // The button goes with the row: focus would fall to the page.
                                            heading.current?.focus();
                                        }}
                                        size="sm"
                                        type="button"
                                        variant="outline"
                                    >
                                        {t`Bring back`}
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}
            {more.length > 0 && (
                <Button
                    className="max-md:h-11"
                    disabled={more.some((read) => read.isFetchingNext)}
                    onClick={() => {
                        for (const read of more) {
                            read.fetchNext();
                        }
                    }}
                    type="button"
                    variant="outline"
                >
                    {t`Load more`}
                </Button>
            )}
            {partial.length > 0 && (
                <p className="text-muted-foreground text-xs">
                    {t`The host holds more ${requestNouns} than it lists here: ${lists.format(partial.map((read) => t`${labels[read.section]}: ${read.items.length} of ${read.total}`))}.`}
                </p>
            )}
            {approximated && (
                <p className="text-muted-foreground text-xs">{t`Yours that are approved come from the host's list of approved ${requestNouns} that are not drafts. Branch protection is not checked.`}</p>
            )}
        </section>
    );
};

export default ReviewQueue;
