"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { Discussion } from "@neore/backend/source-control/types";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { Switch } from "@neore/ui/components/switch";
import { useId, useState } from "react";

import { useKeptText } from "../lib/kept-text";
import { TOUCH } from "../lib/touch";
import { useCommentActions, useDiscussions } from "../lib/use-conversation";
import type { PullRequestAddress } from "../lib/use-develop";
import { useReviewMessages } from "../lib/use-review-messages";
import CommentComposer from "./comment-composer";
import CommentItem from "./comment-item";
import DiscussionActions from "./discussion-actions";
import FailureNotice from "./failure-notice";

/** A comment the host tracks as something to settle, and nobody has: it holds a merge back like an open thread on a line. */
const isOpenFinding = (discussion: Discussion): boolean => discussion.isResolvable && !discussion.isResolved;

interface ConversationProps {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    hostLabel: string;
}

/** One comment on the pull request as a whole, with its replies and its resolved state where the host has them. */
const DiscussionItem = ({ address, capabilities, discussion, hostLabel }: ConversationProps & { discussion: Discussion }) => {
    const { t } = useLingui();
    const [topComment] = discussion.comments;
    const canToggle =
        isHostCapabilityAvailable(capabilities, "review.resolveThreads") && (discussion.isResolved ? discussion.canUnresolve : discussion.canResolve);

    return (
        <li className="space-y-2 px-4 py-3 text-sm">
            {discussion.isResolved && <Badge variant="secondary">{t`Resolved`}</Badge>}
            {isOpenFinding(discussion) && <Badge variant="outline">{t`Unresolved`}</Badge>}
            <ul className="space-y-3">
                {discussion.comments.map((comment) => (
                    <li key={comment.id}>
                        <CommentItem address={address} capabilities={capabilities} comment={comment} hostLabel={hostLabel} />
                    </li>
                ))}
            </ul>
            {topComment !== undefined && (
                <DiscussionActions
                    address={address}
                    canReply={discussion.canReply && isHostCapabilityAvailable(capabilities, "review.replies")}
                    canToggle={canToggle}
                    commentId={topComment.id}
                    discussionId={discussion.id}
                    hostLabel={hostLabel}
                    isResolved={discussion.isResolved}
                />
            )}
        </li>
    );
};

/** The comments on the pull request as a whole, below its description, and a box to add one. */
const Conversation = ({ address, capabilities, hostLabel }: ConversationProps) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const query = useDiscussions(address);
    const { post } = useCommentActions(address);
    const comment = useKeptText("comment");
    const [posted, setPosted] = useState(false);
    const [hidesBots, setHidesBots] = useState(false);
    const botsId = useId();
    const pages = query.data?.pages ?? [];
    const failure = pages.find((page) => page.status !== "ok");
    const discussions = [
        ...new Map(pages.flatMap((page) => (page.status === "ok" ? page.discussions : [])).map((discussion) => [discussion.id, discussion])).values(),
    ];

    // A discussion a person took part in stays: hiding the bot that opened it would leave their answer without its question.
    const withPeople = discussions.filter((discussion) => discussion.comments.some((entry) => entry.isBot !== true));
    const fromBots = discussions.length - withPeople.length;
    const shown = hidesBots ? withPeople : discussions;
    const notes = pages.reduce((sum, page) => sum + (page.status === "ok" ? (page.systemNotes ?? 0) : 0), 0);
    const unresolved = discussions.filter((discussion) => isOpenFinding(discussion)).length;

    return (
        <section aria-labelledby="develop-conversation" className="space-y-3">
            <h3 className="text-sm font-medium" id="develop-conversation">
                {t`Conversation`}
            </h3>
            {unresolved > 0 && (
                <p className="text-muted-foreground text-xs">
                    {query.hasNextPage ? (
                        <Plural one="# comment is unresolved so far" other="# comments are unresolved so far" value={unresolved} />
                    ) : (
                        <Plural one="# comment is unresolved" other="# comments are unresolved" value={unresolved} />
                    )}
                </p>
            )}
            {/* repo-rule-disable-next-line live-region-mounted-with-its-message -- a loading placeholder: it is there from the first render and leaves with the data, so there is no text added to a region that was already on the page */}
            {query.isPending && <Skeleton aria-label={t`Loading`} className="h-20 w-full rounded-xl" role="status" />}
            {query.isError && <FailureNotice label={hostLabel} status="host_error" />}
            {failure && <FailureNotice label={hostLabel} status={failure.status} />}
            {query.data !== undefined && !failure && discussions.length === 0 && <p className="text-muted-foreground text-sm">{t`No comments yet.`}</p>}
            {fromBots > 0 && (
                <div className="flex items-center gap-2 text-sm">
                    <Switch checked={hidesBots} id={botsId} onCheckedChange={setHidesBots} />
                    <label htmlFor={botsId}>{t`Hide comments by bots`}</label>
                    {hidesBots && <span className="text-muted-foreground text-xs">{t`${fromBots} hidden`}</span>}
                </div>
            )}
            {shown.length > 0 && (
                <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                    {shown.map((discussion) => (
                        <DiscussionItem address={address} capabilities={capabilities} discussion={discussion} hostLabel={hostLabel} key={discussion.id} />
                    ))}
                </ul>
            )}
            {notes > 0 && <p className="text-muted-foreground text-xs">{t`Notes ${hostLabel} wrote itself are not listed here: ${notes}.`}</p>}
            {query.hasNextPage && (
                <Button disabled={query.isFetchingNextPage} onClick={() => query.fetchNextPage()} size="sm" variant="outline">
                    {t`Load more`}
                </Button>
            )}
            {/* Always in the page, so its text is announced when it comes. */}
            <p className="text-muted-foreground text-xs" role="status">
                {posted && (query.hasNextPage ? t`Your comment was posted. It is at the end: load more to see it.` : t`Your comment was posted.`)}
            </p>
            {comment.box === null ? (
                <Button
                    className={TOUCH}
                    onClick={() => {
                        setPosted(false);
                        comment.open();
                    }}
                    size="sm"
                    variant="outline"
                >
                    {t`Add a comment`}
                </Button>
            ) : (
                <CommentComposer
                    initial={comment.box.text}
                    label={t`Comment`}
                    onCancel={comment.close}
                    onChange={comment.change}
                    onSubmit={async (body) => {
                        const outcome = await post.mutateAsync(body);

                        if (outcome.status !== "ok") {
                            return messages.write(outcome);
                        }

                        comment.close();
                        setPosted(true);

                        return null;
                    }}
                    submitLabel={t`Post comment`}
                />
            )}
        </section>
    );
};

export default Conversation;
