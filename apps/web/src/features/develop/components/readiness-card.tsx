"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { MergeState } from "@neore/backend/source-control/types";
import { Button, buttonVariants } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import type { Icon } from "@phosphor-icons/react";
import {
    ArrowsClockwiseIcon,
    ArrowSquareOutIcon,
    CheckCircleIcon,
    CircleDashedIcon,
    ClockIcon,
    MinusCircleIcon,
    QuestionIcon,
    WarningCircleIcon,
    XCircleIcon,
} from "@phosphor-icons/react";
import type { ReactNode } from "react";
import { useId } from "react";

import { TOUCH_TARGET } from "@/lib/touch-target";

import { safeExternalUrl } from "../lib/format";
import type { Standing } from "../lib/readiness";
import { baseStanding, bothUnresolved, checksStanding, overallStanding, reviewsStanding, unresolvedOf } from "../lib/readiness";
import type { DevelopTab } from "../lib/search";
import { useChecksSummary } from "../lib/use-checks-summary";
import { useDiscussions } from "../lib/use-conversation";
import type { PullRequestAddress } from "../lib/use-develop";
import { useBranchComparison, usePullRequestChecks } from "../lib/use-develop";
import { useMergeStatus } from "../lib/use-merge";
import { useReadToEnd } from "../lib/use-read-to-end";
import { useRefreshReadiness } from "../lib/use-refresh-readiness";
import { useReviewStanding, useReviewThreads } from "../lib/use-review";
import MergePanel from "./merge-panel";

const ICONS: Record<Standing, { className: string; icon: Icon }> = {
    attention: { className: "text-warning-foreground", icon: WarningCircleIcon },
    blocked: { className: "text-destructive", icon: XCircleIcon },
    loading: { className: "text-muted-foreground", icon: CircleDashedIcon },
    note: { className: "text-muted-foreground", icon: MinusCircleIcon },
    ready: { className: "text-success-foreground", icon: CheckCircleIcon },
    unread: { className: "text-muted-foreground", icon: QuestionIcon },
    waiting: { className: "text-warning-foreground", icon: ClockIcon },
};

const StandingIcon = ({ standing }: { standing: Standing }) => {
    const { className, icon: Icon } = ICONS[standing];

    return <Icon aria-hidden className={cn("size-4 shrink-0", className)} />;
};

/**
 * The answer a host read holds, or that it has none: a refused read and a failed one look the same to a row. A read again that failed
 * keeps the earlier data, which answers for nothing any more.
 */
const readOf = <T extends { status: string }>(query: { data: T | undefined; isError: boolean; isPending: boolean }) => {
    return {
        answer: !query.isError && query.data?.status === "ok" ? (query.data as Extract<T, { status: "ok" }>) : undefined,
        loading: query.isPending && !query.isError,
    };
};

const Row = ({ action, label, standing, text }: { action?: ReactNode; label: string; standing: Standing; text: string }) => (
    <li className="border-border/50 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2 text-sm">
        <StandingIcon standing={standing} />
        <span className="min-w-24 font-medium sm:w-32 sm:shrink-0">{label}</span>
        <span className="text-muted-foreground min-w-40 flex-1 break-words">{text}</span>
        {action}
    </li>
);

/**
 * What stands between an open pull request and its merge, one row per question (checks, reviews, the base branch), each leading to where
 * it is handled, with the merge itself at the foot. A row that could not be read says so, and the card is then never called ready.
 */
const ReadinessCard = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    draft,
    headBranch,
    headSha,
    hostLabel,
    mergeState,
    onOpenTab,
    pullUrl,
    requestNoun,
    stale,
    unconfirmed,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string;
    capabilities: HostCapabilityReportInput;
    draft: boolean;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    /** What the host said of merging on the pull request itself, for a host whose merge status is not offered here. */
    mergeState: MergeState | undefined;
    /** Opens a tab of the page and takes the reader there; `undefined` for a tab the host does not offer. */
    onOpenTab: (tab: DevelopTab) => (() => void) | undefined;
    pullUrl: string;
    requestNoun: string;
    /** Whether the page waits for the host to confirm the comparison: nothing merges meanwhile. A refresh alone does not change the rows. */
    stale: boolean;
    /** The host refused the last refresh of the page, or names no base commit: the rows may answer for another state than its own. */
    unconfirmed: boolean;
}) => {
    const { t } = useLingui();
    const titleId = useId();
    const hasChecks = isHostCapabilityAvailable(capabilities, "pullRequest.checks");
    const readsMergeStatus = isHostCapabilityAvailable(capabilities, "merge.now") || isHostCapabilityAvailable(capabilities, "merge.auto");
    const readsReviews = isHostCapabilityAvailable(capabilities, "review.read");
    const summarizeChecks = useChecksSummary(capabilities);
    const checks = readOf(usePullRequestChecks(address, headSha, hasChecks));
    const reviews = readOf(useReviewStanding(address, headSha, readsReviews));
    const threadsQuery = useReviewThreads(address, readsReviews);
    const discussionsCount = readsReviews && isHostCapabilityAvailable(capabilities, "review.resolveDiscussions");
    const discussionsQuery = useDiscussions(address, discussionsCount);

    // One open thread anywhere counts, so the lists are read to their end.
    useReadToEnd(threadsQuery);
    useReadToEnd(discussionsQuery);

    const inFiles = threadsQuery.isError ? undefined : unresolvedOf(threadsQuery.data?.pages);
    const inConversation = discussionsQuery.isError
        ? undefined
        : unresolvedOf(
              discussionsQuery.data?.pages.map((page) =>
                  page.status === "ok" ? { ...page, threads: page.discussions.filter((discussion) => discussion.isResolvable) } : page,
              ),
          );
    const unresolved = discussionsCount ? bothUnresolved(inFiles, inConversation) : inFiles;
    const isReading = (query: { hasNextPage: boolean; isError: boolean; isPending: boolean }): boolean =>
        (query.isPending || query.hasNextPage) && !query.isError;
    const threadsLoading = isReading(threadsQuery) || (discussionsCount && isReading(discussionsQuery));
    const { isRefreshing, refresh } = useRefreshReadiness(address);
    const merge = useMergeStatus(address, { baseBranch, baseSha, headSha }, readsMergeStatus);
    const comparison = readOf(useBranchComparison(address, { baseBranch, baseSha, headSha }));
    const mergeRead = merge.isPlaceholderData ? { answer: undefined, loading: true } : readOf(merge);
    const state = readsMergeStatus ? mergeRead.answer?.state : mergeState;
    const behindBy = comparison.answer?.behindBy;

    const checksRow = checksStanding(checks);
    const reviewsRow = reviewsStanding(reviews, { answer: unresolved, loading: threadsLoading });
    const baseRow = baseStanding({ answer: state, loading: readsMergeStatus && mergeRead.loading }, { answer: behindBy, loading: comparison.loading });
    const overall = overallStanding(
        [...(hasChecks ? [checksRow] : []), ...(readsReviews ? [reviewsRow] : []), baseRow, ...(unconfirmed ? (["unread"] as const) : [])],
        { draft, state },
    );

    const overallLabels: Record<typeof overall, string> = {
        attention: t`Worth a look`,
        blocked: t`Not ready`,
        loading: t`Waiting for the latest state`,
        ready: t`Nothing in the way`,
        unread: t`Not everything could be read`,
        waiting: t`Not ready yet`,
    };

    const checksText = (): string => {
        if (checksRow === "loading") {
            return t`Reading the checks…`;
        }

        // Checks the account may not see are counted but not listed: that is not "no checks".
        if (checks.answer === undefined || (checks.answer.rollup.state === "none" && !checks.answer.rollup.complete)) {
            return t`Could not read the checks.`;
        }

        if (checksRow === "note") {
            return t`No checks have run for this commit.`;
        }

        const { optional, summary } = summarizeChecks(checks.answer);

        return [summary, optional].filter(Boolean).join(" · ");
    };

    const reviewsText = (): string => {
        if (reviewsRow === "loading") {
            return t`Reading the reviews…`;
        }

        if (reviews.answer === undefined) {
            return t`Could not read the reviews.`;
        }

        const { approvals, changesRequested, complete, earlierApprovals, undatedApprovals } = reviews.answer;
        const open = unresolved?.count ?? 0;

        return [
            changesRequested > 0
                ? t({ message: plural(changesRequested, { one: "# reviewer asks for changes.", other: "# reviewers ask for changes." }) })
                : "",
            approvals > 0 ? t({ message: plural(approvals, { one: "# approval.", other: "# approvals." }) }) : "",
            earlierApprovals > 0
                ? t({ message: plural(earlierApprovals, { one: "# approval on an earlier commit.", other: "# approvals on an earlier commit." }) })
                : "",
            undatedApprovals > 0
                ? t({
                      message: plural(undatedApprovals, {
                          one: "# approval, but for which commit is not known.",
                          other: "# approvals, but for which commit is not known.",
                      }),
                  })
                : "",
            changesRequested === 0 && approvals === 0 && earlierApprovals === 0 && undatedApprovals === 0 && complete ? t`No one has approved this yet.` : "",
            open > 0 && unresolved?.complete === true ? t({ message: plural(open, { one: "# unresolved thread.", other: "# unresolved threads." }) }) : "",
            open > 0 && unresolved?.complete === false
                ? t({ message: plural(open, { one: "At least # unresolved thread.", other: "At least # unresolved threads." }) })
                : "",
            unresolved === undefined ? t`Could not read the review threads.` : "",
            open === 0 && unresolved?.complete === false ? t`Only the first review threads were read.` : "",
            complete ? "" : t`Earlier reviews could not all be read.`,
        ]
            .filter(Boolean)
            .join(" ");
    };

    const baseText = (): string => {
        if (baseRow === "loading") {
            return t`Comparing with ${baseBranch}…`;
        }

        if (state === undefined) {
            return t`Could not read whether this merges cleanly into ${baseBranch}.`;
        }

        if (state === "conflicting") {
            return t`Conflicts with ${baseBranch}.`;
        }

        if (state === "unknown" || state === "draft") {
            return t`${hostLabel} does not say yet whether this merges cleanly into ${baseBranch}.`;
        }

        if (behindBy !== undefined && behindBy > 0) {
            return t`No conflicts, ${plural(behindBy, { one: "# commit", other: "# commits" })} behind ${baseBranch}.`;
        }

        if (state === "behind") {
            return t`No conflicts, but behind ${baseBranch}.`;
        }

        return behindBy === undefined
            ? t`No conflicts. Could not read how far this is behind ${baseBranch}.`
            : t`No conflicts, and up to date with ${baseBranch}.`;
    };

    const tabButton = (tab: DevelopTab, text: string) => {
        const open = onOpenTab(tab);

        return (
            open !== undefined && (
                <Button className="ms-auto -me-2" onClick={open} size="sm" variant="ghost">
                    {text}
                </Button>
            )
        );
    };
    const href = safeExternalUrl(pullUrl);

    return (
        <section aria-labelledby={titleId} className="surface-raised overflow-hidden rounded-xl">
            <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                <h3 className="text-sm font-semibold" id={titleId}>
                    {t`Ready to merge?`}
                </h3>
                <p className="ms-auto flex items-center gap-1.5 text-sm" role="status">
                    <StandingIcon standing={overall} />
                    {overallLabels[overall]}
                </p>
                <Button
                    aria-label={t`Refresh`}
                    className={TOUCH_TARGET}
                    disabled={isRefreshing}
                    focusableWhenDisabled
                    onClick={refresh}
                    size="icon-sm"
                    variant="ghost"
                >
                    <ArrowsClockwiseIcon aria-hidden />
                </Button>
            </div>
            <ul aria-labelledby={titleId}>
                {hasChecks && <Row action={tabButton("checks", t`Open checks`)} label={t`Checks`} standing={checksRow} text={checksText()} />}
                {readsReviews && <Row action={tabButton("files", t`Open review`)} label={t`Reviews`} standing={reviewsRow} text={reviewsText()} />}
                <Row
                    action={
                        href !== undefined &&
                        baseRow !== "ready" &&
                        baseRow !== "loading" && (
                            <a
                                className={cn(buttonVariants({ size: "sm", variant: "ghost" }), "-me-2 ms-auto")}
                                href={href}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                {baseRow === "blocked" ? t`Resolve on ${hostLabel}` : t`Open on ${hostLabel}`}
                                <ArrowSquareOutIcon aria-hidden className="size-3" />
                            </a>
                        )
                    }
                    label={t`Base branch`}
                    standing={baseRow}
                    text={baseText()}
                />
            </ul>
            <div className="border-border/50 border-t p-4 empty:hidden">
                {draft ? (
                    <p className="text-muted-foreground text-sm">{t`This ${requestNoun} is still a draft.`}</p>
                ) : (
                    <MergePanel
                        address={address}
                        baseBranch={baseBranch}
                        baseSha={baseSha}
                        capabilities={capabilities}
                        headBranch={headBranch}
                        headSha={headSha}
                        hostLabel={hostLabel}
                        requestNoun={requestNoun}
                        // A refresh of the header is under way (the Files tab saw another comparison, say): what it would merge is not confirmed yet.
                        stale={stale}
                    />
                )}
            </div>
        </section>
    );
};

export default ReadinessCard;
