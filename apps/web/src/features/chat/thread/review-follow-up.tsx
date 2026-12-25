"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle, DialogTrigger } from "@neore/ui/components/dialog";
import cn from "@neore/ui/utils/cn";
import { ChevronRightIcon, FileDiffIcon } from "lucide-react";
import type { FC } from "react";
import { useId, useMemo, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import { describeRange } from "@/features/chat/host/diff-comments";
import DiffCommentsDraft from "@/features/chat/host/diff-comments-draft";
import type { UIMessage } from "@/lib/agent";

import type { FileSinceReview, TurnSinceReview } from "./changes-since-review";
import { changesSinceReview } from "./changes-since-review";
import HostDiffViewer from "./host-diff-viewer";
import useTurnState from "./use-turn-state";

const TurnFiles: FC<{ files: TurnSinceReview["files"] }> = ({ files }) => (
    <ul className="flex flex-col gap-1 text-xs">
        {files.map((file) => (
            <li className="flex items-center justify-between gap-2" key={file.path}>
                <span className="min-w-0 font-mono break-all">{file.path}</span>
                <span className="flex shrink-0 items-center gap-2">
                    {file.commented && (
                        <span className="text-muted-foreground">
                            <Trans>Commented in the review</Trans>
                        </span>
                    )}
                    <span className="font-mono">
                        <span className="text-green-700 dark:text-green-400">+{file.added}</span>{" "}
                        <span className="text-red-700 dark:text-red-400">−{file.removed}</span>
                    </span>
                </span>
            </li>
        ))}
    </ul>
);

/**
 * One reply's files and, once opened, its diff as it was when that turn ended: a long diff takes seconds to draw, so none is drawn before it
 * is asked for. The paths and the patch are the agent's text, shown as plain text.
 */
const TurnChanges: FC<{ isFirst: boolean; threadId?: string; turn: TurnSinceReview }> = ({ isFirst, threadId, turn }) => {
    const headingId = useId();
    const [isOpen, setIsOpen] = useState(isFirst);
    const [wasOpened, setWasOpened] = useState(isFirst);
    const { files, messageId, number, patch } = turn;
    const title = <Trans>Reply {number} after the review</Trans>;

    if (patch === undefined) {
        return (
            <section aria-labelledby={headingId} className="flex flex-col gap-2">
                <h3 className="text-sm font-medium" id={headingId}>
                    {title}
                </h3>
                <TurnFiles files={files} />
                <p className="text-muted-foreground text-xs">
                    <Trans>The diff of this reply is not available. Its files and their line counts are shown.</Trans>
                </p>
            </section>
        );
    }

    return (
        <Collapsible
            aria-labelledby={headingId}
            className="flex flex-col gap-2"
            onOpenChange={(open) => {
                setIsOpen(open);
                setWasOpened(true);
            }}
            open={isOpen}
            render={<section />}
        >
            <h3 className="text-sm font-medium" id={headingId}>
                <CollapsibleTrigger className="focus-visible:ring-ring flex w-full items-center gap-1 rounded-md py-1 text-left outline-none focus-visible:ring-2">
                    <ChevronRightIcon
                        aria-hidden="true"
                        className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", isOpen && "rotate-90")}
                    />
                    {title}
                </CollapsibleTrigger>
            </h3>
            <TurnFiles files={files} />
            {/* Only hidden when closed again: a comment being written in it is kept. */}
            <CollapsibleContent keepMounted={wasOpened}>
                <HostDiffViewer comment={threadId === undefined ? undefined : { messageId, threadId }} patch={patch} />
            </CollapsibleContent>
        </Collapsible>
    );
};

/**
 * Under a review sent to a coding agent: for each comment, whether a later reply changed its file, and the later replies' diffs. A row
 * mounts it only for a message that starts like a review, because it follows the message list.
 */
const ReviewFollowUp: FC<{ message: UIMessage }> = ({ message }) => {
    const { t } = useLingui();
    const { isStreaming, messages } = useChatMessages();
    const { thread, threadId } = useChatThread();
    const { data: sessionData } = useAuthSession();
    const turnState = useTurnState(threadId, messages.at(-1)?.id, isStreaming);
    const changes = useMemo(() => changesSinceReview(messages, message.id, turnState), [message.id, messages, turnState]);

    // Someone the chat is shared with is not told that a computer runs it; a recorded change, which they are sent, says the same.
    if (!changes || (thread?.runner !== "host" && changes.turns.length === 0)) {
        return null;
    }

    // As on the replies themselves (`host-changes-of-thread.tsx`): only the owner comments, anyone else reads.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;
    const commentThreadId = isOwner ? threadId : undefined;
    const { comments, turns } = changes;
    const firstWithDiff = turns.find((turn) => turn.patch !== undefined);
    const removed = t`removed`;
    const sinceText: Record<FileSinceReview, string> = {
        changed: t`Changed after the review`,
        gone: t`Deleted or moved after the review`,
        unrecorded: t`No change recorded since`,
        waiting: t`No change reported yet`,
    };

    return (
        <section aria-label={t`Changes since this review`} className="not-prose mx-auto w-full max-w-(--thread-max-width) pb-(--density-message-gap)">
            <div className="surface-raised overflow-hidden rounded-xl text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <p className="font-medium">
                        <Trans>Changes since this review</Trans>
                    </p>
                    {turns.length > 0 && (
                        <Dialog>
                            <DialogTrigger render={<Button size="sm" type="button" variant="outline" />}>
                                <FileDiffIcon aria-hidden="true" className="size-4" />
                                <Trans>Open later changes</Trans>
                            </DialogTrigger>
                            <DialogContent className="max-w-3xl">
                                <DialogHeader>
                                    <DialogTitle>
                                        <Trans>Changes since this review</Trans>
                                    </DialogTitle>
                                    <DialogDescription>
                                        <Plural
                                            one="# reply after the review changed files. Its diff is shown as it was when the reply ended."
                                            other="# replies after the review changed files. Each diff is shown as it was when that reply ended."
                                            value={turns.length}
                                        />
                                    </DialogDescription>
                                </DialogHeader>
                                <DialogPanel className="flex flex-col gap-6">
                                    {turns.map((turn) => (
                                        <TurnChanges isFirst={turn === firstWithDiff} key={turn.messageId} threadId={commentThreadId} turn={turn} />
                                    ))}
                                    {commentThreadId !== undefined && <DiffCommentsDraft threadId={commentThreadId} />}
                                </DialogPanel>
                            </DialogContent>
                        </Dialog>
                    )}
                </div>
                <ul className="border-border/50 divide-border/50 divide-y border-t">
                    {comments.map((comment, index) => (
                        // eslint-disable-next-line react-x/no-array-index-key -- a sent message's comments never change, and two can be identical
                        <li className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs" key={index}>
                            <span className="min-w-0">
                                <span className="block truncate font-mono">
                                    {comment.range ? `${comment.path}:${describeRange(comment.range, removed)}` : comment.path}
                                </span>
                                <span className="text-muted-foreground block truncate">{comment.text}</span>
                            </span>
                            <span className="shrink-0">{sinceText[comment.since]}</span>
                        </li>
                    ))}
                </ul>
            </div>
        </section>
    );
};

export default ReviewFollowUp;
