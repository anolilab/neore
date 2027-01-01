"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { IssueComment, IssuePullRequest, IssueRef } from "@neore/backend/source-control/issue-types";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { ArrowSquareOutIcon, GitPullRequestIcon } from "@phosphor-icons/react";
import { Link } from "@tanstack/react-router";
import { useMemo } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { formatWhen, safeExternalUrl } from "../lib/format";
import { isPassing, issueFailure, useIssue, useMoreIssueComments } from "../lib/use-issues";
import { HostTextContext } from "../lib/use-media";
import FailureNotice from "./failure-notice";
import HostMarkdown from "./host-markdown";
import { IssueLabels, useIssueState } from "./issue-parts";
import WorkOnIssue from "./work-on-issue";

const Comment = ({ comment }: { comment: IssueComment }) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();

    return (
        <li className="surface-raised space-y-2 rounded-xl p-4">
            <p className="text-muted-foreground flex flex-wrap items-baseline gap-x-2 text-xs">
                <span className="text-foreground text-sm font-medium">{shownLogin(comment.authorLogin)}</span>
                <time dateTime={new Date(comment.createdAt).toISOString()}>{formatWhen(comment.createdAt, i18n.locale)}</time>
            </p>
            {comment.hidden ? <p className="text-muted-foreground text-sm">{t`A maintainer hid this comment.`}</p> : <HostMarkdown text={comment.body} />}
            {comment.bodyTruncated && <p className="text-muted-foreground text-xs">{t`This comment is cut short.`}</p>}
        </li>
    );
};

const LinkedPullRequests = ({ pulls }: { pulls: ReadonlyArray<IssuePullRequest> }) => {
    const { t } = useLingui();
    const states: Record<IssuePullRequest["state"], string> = { closed: t`Closed`, draft: t`Draft`, merged: t`Merged`, open: t`Open` };

    return (
        <section aria-label={t`Linked changes`} className="space-y-2">
            <h3 className="text-sm font-semibold">{t`Linked changes`}</h3>
            <ul className="space-y-1">
                {pulls.map((pull) => (
                    <li className="flex flex-wrap items-center gap-2 text-sm" key={`${pull.repository}#${pull.number}`}>
                        <GitPullRequestIcon aria-hidden className="text-muted-foreground size-4 shrink-0" />
                        <Link
                            className="text-primary-text min-w-0 font-medium wrap-anywhere underline"
                            search={{ number: pull.number, repository: pull.repository }}
                            to="/develop"
                        >
                            {pull.title}
                        </Link>
                        <span className="text-muted-foreground font-mono text-xs">#{pull.number}</span>
                        <Badge variant={pull.state === "open" ? "default" : "secondary"}>{states[pull.state]}</Badge>
                    </li>
                ))}
            </ul>
        </section>
    );
};

const Comments = ({
    address,
    first,
    hostLabel,
    total,
}: {
    address: IssueRef;
    first: { endCursor: string | null; hasMore: boolean; items: IssueComment[] };
    hostLabel: string;
    total: number;
}) => {
    const { t } = useLingui();
    const more = useMoreIssueComments(address, first.endCursor);
    const failure = more.isError ? issueFailure(more.error) : undefined;
    const pages = more.data?.pages ?? [];
    // A comment removed between two reads shifts the pages, so one can come twice: keep its first place.
    const comments = [...new Map([...first.items, ...pages.flatMap((page) => page.comments.items)].map((comment) => [comment.id, comment])).values()];
    const hasMore = pages.length === 0 ? first.hasMore : more.hasNextPage;

    return (
        <section aria-label={t`Comments`} className="space-y-3">
            <h3 className="text-sm font-semibold">
                <Plural one="# comment" other="# comments" value={total} />
            </h3>
            {comments.length > 0 && (
                <ol className="space-y-3">
                    {comments.map((comment) => (
                        <Comment comment={comment} key={comment.id} />
                    ))}
                </ol>
            )}
            {failure !== undefined && <FailureNotice label={hostLabel} {...failure} />}
            {hasMore && (
                <Button disabled={more.isFetching} focusableWhenDisabled onClick={() => more.fetchNextPage()} variant="outline">
                    {more.isFetching ? t`Loading…` : t`Load more comments`}
                </Button>
            )}
        </section>
    );
};

/** One issue: what it says, what is already being done about it, and the conversation. */
const IssueView = ({ address, hostLabel, requestNoun }: { address: IssueRef; hostLabel: string; requestNoun: string }) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();
    const issue = useIssue(address);
    const failure = issue.isError ? issueFailure(issue.error) : undefined;
    const answer = failure === undefined || isPassing(failure.status) ? issue.data : undefined;
    const state = useIssueState(answer?.detail ?? { closedAs: null, state: "open" });

    const rules = answer?.text;
    const hostText = useMemo(() => (rules === undefined ? null : { rules }), [rules]);

    const notice = failure !== undefined && (
        <div className="space-y-2">
            <FailureNotice label={hostLabel} {...failure} />
            <Button disabled={issue.isFetching} focusableWhenDisabled onClick={() => issue.retryRead()} size="sm" variant="outline">
                {t`Try again`}
            </Button>
        </div>
    );

    if (answer === undefined) {
        return (
            notice || (
                <div aria-label={t`Loading`} className="space-y-3" role="status">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-7 w-3/4" />
                    <Skeleton className="h-48 w-full" />
                </div>
            )
        );
    }

    const { comments, detail } = answer;
    const href = safeExternalUrl(detail.url);

    return (
        <HostTextContext value={hostText}>
            <article aria-labelledby="develop-issue-title" className="space-y-5">
                {notice}
                <header className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={detail.state === "open" ? "default" : "secondary"}>{state}</Badge>
                        <span className="text-muted-foreground font-mono text-xs">
                            {detail.repository}#{detail.number}
                        </span>
                        {href && (
                            <a
                                className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline"
                                href={href}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                {t`Open on ${hostLabel}`}
                                <ArrowSquareOutIcon aria-hidden className="size-3" />
                            </a>
                        )}
                    </div>
                    <h2 className="text-lg font-semibold wrap-anywhere" id="develop-issue-title">
                        {detail.title}
                    </h2>
                    <p className="text-muted-foreground text-sm">
                        {t`Opened by ${shownLogin(detail.authorLogin)}, ${formatWhen(detail.createdAt, i18n.locale)}`}
                        {detail.assignees.length > 0 && (
                            <span className="block">{t`Assigned to ${detail.assignees.map((login) => shownLogin(login)).join(", ")}`}</span>
                        )}
                        {detail.milestone !== null && <span className="block">{t`Milestone: ${detail.milestone}`}</span>}
                    </p>
                    {detail.labels.length > 0 && <IssueLabels labels={detail.labels} />}
                </header>
                <div className="surface-raised rounded-xl p-4">
                    {detail.body.trim() === "" ? (
                        <p className="text-muted-foreground text-sm">{t`No description provided.`}</p>
                    ) : (
                        <HostMarkdown text={detail.body} />
                    )}
                    {detail.bodyTruncated && <p className="text-muted-foreground mt-2 text-xs">{t`The description is cut short.`}</p>}
                </div>
                <WorkOnIssue address={address} canStart={detail.state === "open"} hostLabel={hostLabel} requestNoun={requestNoun} url={detail.url} />
                {detail.pullRequests.length > 0 && <LinkedPullRequests pulls={detail.pullRequests} />}
                <Comments address={address} first={comments} hostLabel={hostLabel} total={detail.commentCount} />
            </article>
        </HostTextContext>
    );
};

export default IssueView;
