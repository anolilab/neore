"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useRef, useState } from "react";

import { useReportFocusLoss } from "@/lib/focus-loss";

import { useKeptText } from "../lib/kept-text";
import type { PullRequestAddress } from "../lib/use-develop";
import { useReviewActions } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import CommentComposer from "./comment-composer";

const noop = (): void => undefined;

/** Replying to a comment on the pull request as a whole, and resolving it or opening it again, where the host lets the reader. */
const DiscussionActions = ({
    address,
    canReply,
    canToggle,
    commentId,
    discussionId,
    hostLabel,
    isResolved = false,
    onDone,
    onFocusLost = noop,
}: {
    address: PullRequestAddress;
    canReply: boolean;
    canToggle: boolean;
    /** The comment a reply goes to. */
    commentId: string;
    discussionId: string;
    hostLabel: string;
    isResolved?: boolean;
    /** Told once the host took a reply or a change. */
    onDone?: () => void;
    /** Told when these go away while one of them holds focus. */
    onFocusLost?: () => void;
}) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const actions = useReviewActions(address);
    const reply = useKeptText(`reply:${discussionId}`);
    const [resolveError, setResolveError] = useState<string | null>(null);
    const root = useRef<HTMLDivElement>(null);

    useReportFocusLoss(onFocusLost, root);

    if (reply.box !== null) {
        return (
            <div ref={root}>
                <CommentComposer
                    initial={reply.box.text}
                    label={t`Reply`}
                    onCancel={reply.close}
                    onChange={reply.change}
                    onSubmit={async (body) => {
                        const outcome = await actions.reply.mutateAsync({ body, commentId });

                        if (outcome.status !== "ok") {
                            return messages.write(outcome);
                        }

                        reply.close();
                        onDone?.();

                        return null;
                    }}
                    submitLabel={t`Send reply now`}
                />
            </div>
        );
    }

    if (!canReply && !canToggle) {
        return null;
    }

    const toggle = async () => {
        setResolveError(null);

        const outcome = await actions.resolve.mutateAsync({ resolved: !isResolved, threadId: discussionId }).catch(() => {
            return { status: "failed" };
        });

        if (outcome.status === "ok") {
            onDone?.();
        } else {
            setResolveError(messages.write(outcome));
        }
    };

    return (
        <div className="space-y-2" ref={root}>
            <div className="flex gap-2">
                {canReply && (
                    <Button onClick={() => reply.open()} size="sm" variant="outline">
                        {t`Reply`}
                    </Button>
                )}
                {canToggle && (
                    <Button disabled={actions.resolve.isPending} focusableWhenDisabled onClick={toggle} size="sm" variant="ghost">
                        {isResolved ? t`Reopen` : t`Resolve`}
                    </Button>
                )}
            </div>
            {resolveError !== null && (
                <p className="text-destructive text-xs" role="alert">
                    {resolveError}
                </p>
            )}
        </div>
    );
};

export default DiscussionActions;
