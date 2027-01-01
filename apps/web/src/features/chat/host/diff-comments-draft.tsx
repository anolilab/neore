"use client";

/**
 * The comments drafted on a thread's diffs, with the one action that sends them to the coding agent as a message
 * (acp-agent-host.md §4.9). Shown under the diff and above the composer; renders nothing but its (empty)
 * live region while there is no draft, so the count is announced when the first comment is added.
 */

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { DiffComment } from "@neore/client-runtime";
import { describeRange } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { PaperPlaneTiltIcon, XIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useRef } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { revealHidden } from "@/lib/reveal-hidden";
import { TOUCH_TARGET } from "@/lib/touch-target";

import { useDiffCommentStore, useEditedReviewMessage } from "./diff-comments-store";
import useSendDiffComments from "./use-send-diff-comments";

const placeOf = ({ path, range }: DiffComment, removed: string): string => {
    const shown = revealHidden(path).text;

    return range ? `${shown}:${describeRange(range, removed)}` : shown;
};

const DiffCommentsDraft: FC<{ takesFocus?: boolean; threadId: string }> = ({ takesFocus = false, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { comments, composed, send, sending } = useSendDiffComments(threadId);
    const { data: session } = useQuery(crpc.acp.functions.getHostSession.queryOptions({ threadId }));
    const { data: live } = useQuery(crpc.chat.streaming.getActiveStreamForThread.queryOptions({ threadId: threadId as Id<"threads"> }));
    const running = live !== null && live !== undefined;
    // As in the composer: a chat whose ended session can be reopened still takes a message, which opens a new session.
    const ended = session?.status === "ended" && (session.canReopen ?? session.canResumeFork) !== true;
    const count = comments.length;
    const edited = useEditedReviewMessage(threadId);
    const removed = t`removed`;
    const section = useRef<HTMLElement>(null);

    const isFocusDue = useDiffCommentStore((state) => takesFocus && state.focusDue[threadId] === true);

    // Opened from a message further up: the person is taken to the comments they asked to change, once for each time they ask.
    useEffect(() => {
        if (!isFocusDue) {
            return;
        }

        section.current?.focus();
        useDiffCommentStore.getState().focused(threadId);
    }, [isFocusDue, threadId]);

    return (
        <section
            aria-label={t`Comments for the agent`}
            className={count === 0 ? "sr-only" : "ph-no-capture bg-muted flex flex-col gap-2 rounded-lg border p-3 text-sm"}
            ref={section}
            tabIndex={-1}
        >
            <p className={count === 0 ? undefined : "font-medium"} role="status">
                {count > 0 && <Plural one="# comment ready to send to the agent" other="# comments ready to send to the agent" value={count} />}
            </p>
            {count > 0 && (
                <>
                    {edited !== undefined && (
                        <div className="flex items-start justify-between gap-2 text-xs">
                            <p className="text-muted-foreground">
                                <Trans>These take the place of your earlier review: what came after it leaves the chat. The agent still remembers it.</Trans>
                            </p>
                            <Button onClick={() => useDiffCommentStore.getState().stopEditing(threadId)} size="sm" type="button" variant="ghost">
                                <Trans>Send as a new message</Trans>
                            </Button>
                        </div>
                    )}
                    <ul className="flex flex-col gap-1">
                        {comments.map((comment) => (
                            <li className="flex items-start justify-between gap-2" key={comment.id}>
                                <span className="min-w-0">
                                    <span className="block truncate font-mono text-xs">{placeOf(comment, removed)}</span>
                                    <span className="line-clamp-2 break-words">{comment.text}</span>
                                </span>
                                <Button
                                    aria-label={t`Remove the comment on ${placeOf(comment, removed)}`}
                                    className={TOUCH_TARGET}
                                    onClick={() => useDiffCommentStore.getState().remove(threadId, comment.id)}
                                    size="icon-sm"
                                    type="button"
                                    variant="ghost"
                                >
                                    <XIcon aria-hidden="true" className="size-4" />
                                </Button>
                            </li>
                        ))}
                    </ul>
                    {!composed.ok && composed.reason === "too_long" && (
                        <p className="text-warning-foreground text-xs" role="alert">
                            <Trans>These comments are too long to send as one message. Remove or shorten some.</Trans>
                        </p>
                    )}
                    {composed.ok && composed.truncated && (
                        <p className="text-muted-foreground text-xs">
                            <Trans>Quoted diff lines will be shortened to fit; your comments are sent in full.</Trans>
                        </p>
                    )}
                    {running && (
                        <p className="text-muted-foreground text-xs">
                            <Trans>The agent is working. You can send these when it is done.</Trans>
                        </p>
                    )}
                    <div className="flex gap-2">
                        <Button
                            disabled={!composed.ok || sending || running || ended}
                            onClick={() => {
                                void send();
                            }}
                            size="sm"
                            type="button"
                        >
                            <PaperPlaneTiltIcon aria-hidden="true" className="size-4" />
                            <Trans>Send to agent</Trans>
                        </Button>
                        <Button disabled={sending} onClick={() => useDiffCommentStore.getState().clear(threadId)} size="sm" type="button" variant="outline">
                            <Trans>Discard comments</Trans>
                        </Button>
                    </div>
                </>
            )}
        </section>
    );
};

export default DiffCommentsDraft;
