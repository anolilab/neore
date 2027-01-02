"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import type { IssueSummary } from "@neore/backend/source-control/issue-types";
import { Button } from "@neore/ui/components/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@neore/ui/components/empty";
import { Kbd } from "@neore/ui/components/kbd";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { ArrowsClockwiseIcon, ChatCircleIcon, GitPullRequestIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";
import { TOUCH_TARGET } from "@/lib/touch-target";

import { formatWhen } from "../lib/format";
import type { IssuesSearch } from "../lib/issues-search";
import { activeFilters } from "../lib/issues-search";
import type { useIssueList } from "../lib/use-issues";
import { isPassing, issueFailure } from "../lib/use-issues";
import FailureNotice from "./failure-notice";
import { IssueLabels, IssueStateIcon } from "./issue-parts";

/** Labels a row shows before it counts the rest, so the title keeps its room. */
const ROW_LABELS = 3;

const IssueRow = ({
    isCurrent,
    isTabStop,
    issue,
    onFocus,
    search,
}: {
    isCurrent: boolean;
    issue: IssueSummary;
    isTabStop: boolean;
    onFocus: () => void;
    search: IssuesSearch;
}) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();

    return (
        <li className="[contain-intrinsic-size:auto_2.5rem] [content-visibility:auto]">
            <Link
                className={cn(
                    "focus-visible:ring-ring flex w-full gap-2.5 px-4 py-2.5 outline-none focus-visible:ring-2 focus-visible:ring-inset @[52rem]:h-10 @[52rem]:items-center @[52rem]:py-0",
                    isCurrent ? "surface-well" : "hover:bg-muted/50",
                )}
                data-issue-number={issue.number}
                onFocus={onFocus}
                resetScroll={false}
                search={{ ...search, number: issue.number }}
                // One stop for the whole list: the arrow keys move inside it, Tab moves past it.
                tabIndex={isTabStop ? 0 : -1}
                to="/develop/issues"
            >
                <IssueStateIcon issue={issue} />
                {/* One line where the list has the width for it, stacked beside an open issue and on a phone. */}
                <span className="flex min-w-0 flex-1 flex-col gap-1 @[52rem]:flex-row @[52rem]:items-center @[52rem]:gap-3">
                    <span className="text-muted-foreground hidden w-12 shrink-0 text-xs tabular-nums @[52rem]:inline">#{issue.number}</span>
                    <span className="line-clamp-2 text-sm font-medium wrap-anywhere @[52rem]:line-clamp-1">{issue.title}</span>
                    <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs @[52rem]:order-last @[52rem]:ml-auto @[52rem]:shrink-0 @[52rem]:flex-nowrap @[52rem]:gap-x-3">
                        <span className="tabular-nums @[52rem]:hidden">#{issue.number}</span>
                        {issue.openPullRequests > 0 && (
                            <span className="inline-flex items-center gap-1">
                                <GitPullRequestIcon aria-hidden className="size-3" />
                                {t`In progress`}
                            </span>
                        )}
                        {issue.assignees.length > 0 && (
                            <span className="max-w-48 truncate">{t`Assigned to ${issue.assignees.map((login) => shownLogin(login)).join(", ")}`}</span>
                        )}
                        {issue.commentCount > 0 && (
                            <span className="inline-flex items-center gap-1 tabular-nums">
                                <ChatCircleIcon aria-hidden className="size-3" />
                                <span aria-hidden>{issue.commentCount}</span>
                                <span className="sr-only">
                                    <Plural one="# comment" other="# comments" value={issue.commentCount} />
                                </span>
                            </span>
                        )}
                        <span className="max-w-32 truncate">{shownLogin(issue.authorLogin)}</span>
                        <time className="@[52rem]:w-24 @[52rem]:text-right" dateTime={new Date(issue.updatedAt).toISOString()}>
                            {formatWhen(issue.updatedAt, i18n.locale)}
                        </time>
                    </span>
                    {issue.labels.length > 0 && (
                        <span className="@[52rem]:shrink-0">
                            <IssueLabels labels={issue.labels} max={ROW_LABELS} />
                        </span>
                    )}
                </span>
            </Link>
        </li>
    );
};

/** The page's keys, where the list has the width to show them and there is a keyboard to press them on. */
const KeyHints = () => {
    const { t } = useLingui();
    const hints = [
        { keys: ["J", "K"], text: t`Move through the list` },
        { keys: ["Enter"], text: t`Open an issue` },
        { keys: ["/"], text: t`Search` },
    ];

    return (
        <dl className="hidden items-center gap-4 pr-2 @[52rem]:flex pointer-coarse:hidden">
            {hints.map((hint) => (
                <div className="flex items-center gap-1.5" key={hint.text}>
                    <dt className="flex gap-1">
                        {hint.keys.map((key) => (
                            <Kbd key={key}>{key}</Kbd>
                        ))}
                    </dt>
                    <dd>{hint.text}</dd>
                </div>
            ))}
        </dl>
    );
};

/** The matching issues. It only shows what `issues` holds, so opening an issue beside it never moves or reloads it. */
const IssueList = ({
    hostLabel,
    issues,
    onClearFilters,
    search,
}: {
    hostLabel: string;
    issues: ReturnType<typeof useIssueList>;
    onClearFilters: () => void;
    search: IssuesSearch;
}) => {
    const { i18n, t } = useLingui();
    const [focused, setFocused] = useState<number | undefined>(undefined);

    if (issues.isPending) {
        return (
            <div aria-label={t`Loading`} className="space-y-2" role="status">
                {["a", "b", "c", "d", "e", "f"].map((key) => (
                    <Skeleton className="h-16 w-full" key={key} />
                ))}
            </div>
        );
    }

    const failure = issues.isError ? issueFailure(issues.error) : undefined;
    // A refusal that says access is gone takes the rows with it; one that passes leaves them.
    const read = failure === undefined || isPassing(failure.status) ? (issues.data?.pages ?? []) : [];
    // Sorted by update time, so an issue touched between two page loads shows on both: it keeps its first place, with the later data.
    const rows = [...new Map(read.flatMap((page) => page.items).map((issue) => [issue.number, issue])).values()];

    const retryButton = (
        <Button onClick={() => issues.retryRead()} size="sm" variant="outline">
            {t`Try again`}
        </Button>
    );

    if (rows.length === 0 && failure !== undefined) {
        return (
            <div className="space-y-2">
                <FailureNotice label={hostLabel} {...failure} />
                {retryButton}
            </div>
        );
    }

    const last = read.at(-1);
    const total = last?.total ?? 0;
    const countText =
        rows.length < total ? (
            t`${rows.length} of ${plural(total, { one: "# issue", other: "# issues" })}`
        ) : (
            <Plural one="# issue" other="# issues" value={total} />
        );
    const numbers = new Set(rows.map((issue) => issue.number));
    const tabStop = [focused, search.number].find((number) => number !== undefined && numbers.has(number)) ?? rows[0]?.number;
    const filtered = activeFilters(search) > 0;
    const repo = last?.repository ?? search.repository ?? "";

    return (
        <div aria-busy={issues.isFetching} className="@container space-y-3">
            <div className="text-muted-foreground flex h-7 items-center gap-2 text-xs any-pointer-coarse:h-11">
                <p className="mr-auto" role="status">
                    {issues.isPlaceholderData ? t`Searching…` : countText}
                </p>
                {rows.length > 0 && <KeyHints />}
                {filtered && rows.length > 0 && (
                    <Button onClick={onClearFilters} size="sm" variant="ghost">
                        {t`Clear filters`}
                    </Button>
                )}
                <Button
                    aria-label={t`Refresh`}
                    className={TOUCH_TARGET}
                    disabled={issues.isFetching}
                    focusableWhenDisabled
                    onClick={() => issues.refetch()}
                    size="icon-sm"
                    variant="ghost"
                >
                    <ArrowsClockwiseIcon aria-hidden />
                </Button>
            </div>
            {rows.length === 0 && !issues.isPlaceholderData && (
                <Empty>
                    <EmptyHeader>
                        <EmptyTitle>{last?.issuesEnabled === false ? t`Issues are turned off` : t`No matching issues`}</EmptyTitle>
                        <EmptyDescription>
                            {last?.issuesEnabled === false && t`${repo} does not use issues on ${hostLabel}.`}
                            {last?.issuesEnabled !== false && filtered && t`Nothing in ${repo} matches these filters.`}
                            {last?.issuesEnabled !== false && !filtered && t`${repo} has no issues in this state.`}
                        </EmptyDescription>
                    </EmptyHeader>
                    {filtered && last?.issuesEnabled !== false && (
                        <EmptyContent>
                            <Button onClick={onClearFilters} variant="outline">
                                {t`Clear filters`}
                            </Button>
                        </EmptyContent>
                    )}
                </Empty>
            )}
            {rows.length > 0 && (
                <ul
                    aria-label={t`Issues of ${repo}`}
                    className={cn("surface-raised divide-border/50 divide-y overflow-hidden rounded-xl", issues.isPlaceholderData && "opacity-60")}
                    data-issue-list
                >
                    {rows.map((issue) => (
                        <IssueRow
                            isCurrent={issue.number === search.number}
                            issue={issue}
                            isTabStop={issue.number === tabStop}
                            key={issue.number}
                            onFocus={() => setFocused(issue.number)}
                            search={search}
                        />
                    ))}
                </ul>
            )}
            {rows.length > 0 && failure !== undefined && (
                <div className="space-y-2">
                    <FailureNotice label={hostLabel} {...failure} />
                    {retryButton}
                </div>
            )}
            {issues.hasNextPage && !issues.isPlaceholderData && failure === undefined && (
                <Button data-issue-more disabled={issues.isFetchingNextPage} focusableWhenDisabled onClick={() => issues.fetchNextPage()} variant="outline">
                    {issues.isFetchingNextPage ? t`Loading…` : t`Load more`}
                </Button>
            )}
            {!issues.hasNextPage && failure === undefined && last?.truncated === true && (
                <p className="text-muted-foreground text-xs">
                    {t`${hostLabel} lists only the first ${rows.length.toLocaleString(i18n.locale)} matches. Narrow the filters to reach the rest.`}
                </p>
            )}
        </div>
    );
};

export default IssueList;
