"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { Discussion } from "@neore/backend/source-control/types";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { useState } from "react";

import { useKeptText } from "../lib/kept-text";
import { useCommentActions, useDiscussions } from "../lib/use-conversation";
import type { PullRequestAddress } from "../lib/use-develop";
import { useReviewActions } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import CommentComposer from "./comment-composer";
import CommentItem from "./comment-item";
import FailureNotice from "./failure-notice";

interface ConversationProps {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    hostLabel: string;
}

/** One comment on the pull request as a whole, with its replies and its resolved state where the host has them. */
const DiscussionItem = ({ address, capabilities, discussion, hostLabel }: ConversationProps & { discussion: Discussion }) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const actions = useReviewActions(address);
    const reply = useKeptText(`reply:${discussion.id}`);
    const [resolveError, setResolveError] = useState<string | null>(null);
    const [topComment] = discussion.comments;
    const canReply = discussion.canReply && topComment !== undefined && isHostCapabilityAvailable(capabilities, "review.replies");
    const canToggle =
        isHostCapabilityAvailable(capabilities, "review.resolveThreads") && (discussion.isResolved ? discussion.canUnresolve : discussion.canResolve);

    const toggle = async () => {
        setResolveError(null);

        const outcome = await actions.resolve.mutateAsync({ resolved: !discussion.isResolved, threadId: discussion.id }).catch(() => {
            return { status: "failed" };
        });

        if (outcome.status !== "ok") {
            setResolveError(messages.write(outcome));
        }
    };

    return (
        <li className="space-y-2 px-4 py-3 text-sm">
            {discussion.isResolved && <Badge variant="secondary">{t`Resolved`}</Badge>}
            <ul className="space-y-3">
                {discussion.comments.map((comment) => (
                    <li key={comment.id}>
                        <CommentItem address={address} capabilities={capabilities} comment={comment} hostLabel={hostLabel} />
                    </li>
                ))}
            </ul>
            {reply.box !== null && topComment !== undefined ? (
                <CommentComposer
                    initial={reply.box.text}
                    label={t`Reply`}
                    onCancel={reply.close}
                    onChange={reply.change}
                    onSubmit={async (body) => {
                        const outcome = await actions.reply.mutateAsync({ body, commentId: topComment.id });

                        if (outcome.status !== "ok") {
                            return messages.write(outcome);
                        }

                        reply.close();

                        return null;
                    }}
                    submitLabel={t`Send reply now`}
                />
            ) : (
                (canReply || canToggle) && (
                    <div className="flex gap-2">
                        {canReply && (
                            <Button onClick={() => reply.open()} size="sm" variant="outline">
                                {t`Reply`}
                            </Button>
                        )}
                        {canToggle && (
                            <Button disabled={actions.resolve.isPending} onClick={toggle} size="sm" variant="ghost">
                                {discussion.isResolved ? t`Reopen` : t`Resolve`}
                            </Button>
                        )}
                    </div>
                )
            )}
            {resolveError !== null && (
                <p className="text-destructive text-xs" role="alert">
                    {resolveError}
                </p>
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
    const pages = query.data?.pages ?? [];
    const failure = pages.find((page) => page.status !== "ok");
    const discussions = [
        ...new Map(pages.flatMap((page) => (page.status === "ok" ? page.discussions : [])).map((discussion) => [discussion.id, discussion])).values(),
    ];

    return (
        <section aria-labelledby="develop-conversation" className="space-y-3">
            <h3 className="text-sm font-medium" id="develop-conversation">
                {t`Conversation`}
            </h3>
            {query.isPending && <Skeleton aria-label={t`Loading`} className="h-20 w-full rounded-xl" role="status" />}
            {query.isError && <FailureNotice label={hostLabel} status="host_error" />}
            {failure && <FailureNotice label={hostLabel} status={failure.status} />}
            {query.data !== undefined && !failure && discussions.length === 0 && <p className="text-muted-foreground text-sm">{t`No comments yet.`}</p>}
            {discussions.length > 0 && (
                <ul className="surface-raised divide-border/50 divide-y overflow-hidden rounded-xl">
                    {discussions.map((discussion) => (
                        <DiscussionItem address={address} capabilities={capabilities} discussion={discussion} hostLabel={hostLabel} key={discussion.id} />
                    ))}
                </ul>
            )}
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
