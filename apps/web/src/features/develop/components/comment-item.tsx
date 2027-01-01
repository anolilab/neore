"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { ThreadComment } from "@neore/backend/source-control/types";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { formatDateTime } from "@neore/ui/utils/locale-format";
import { useLayoutEffect, useRef } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import { useKeptText } from "../lib/kept-text";
import { TOUCH } from "../lib/touch";
import { useCommentActions } from "../lib/use-conversation";
import type { PullRequestAddress } from "../lib/use-develop";
import { useReviewMessages } from "../lib/use-review-messages";
import CommentComposer from "./comment-composer";
import HostMarkdown from "./host-markdown";

/** One comment from the host: who wrote it and when, its text, and a way to change it when it is the reader's own. */
const CommentItem = ({
    address,
    capabilities,
    comment,
    hostLabel,
}: {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    comment: ThreadComment;
    hostLabel: string;
}) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();
    const messages = useReviewMessages(hostLabel);
    const { edit } = useCommentActions(address);
    // It holds the text the edit started from: a refresh under an open box must not change what the host's text is compared with.
    const { box, change, close, open } = useKeptText(`edit:${comment.id}`);
    const editButton = useRef<HTMLButtonElement>(null);
    const returnFocus = useRef(false);
    const when = formatDateTime(comment.createdAt, i18n.locale, { dateStyle: "medium", timeStyle: "short" });
    const written = `${shownLogin(comment.authorLogin)} · ${when}`;
    // A text that was cut short is not offered: saving it would drop the rest of the comment.
    const canEdit = comment.canEdit === true && comment.bodyTruncated !== true && isHostCapabilityAvailable(capabilities, "review.editComments");

    const finish = () => {
        returnFocus.current = true;
        close();
    };

    // The box goes with the control that closed it: focus goes back to the button that opened it.
    useLayoutEffect(() => {
        if (!(box === null && returnFocus.current)) {
            return;
        }

        returnFocus.current = false;
        editButton.current?.focus();
    }, [box]);

    return (
        <>
            <div className="flex items-center justify-between gap-2">
                <p className="text-muted-foreground flex flex-wrap items-center gap-2 font-mono text-xs">
                    {comment.url === undefined ? (
                        written
                    ) : (
                        <a className="underline-offset-2 hover:underline" href={comment.url} rel="noopener noreferrer" target="_blank">
                            {written}
                        </a>
                    )}
                    {comment.isBot === true && <Badge variant="outline">{t`Bot`}</Badge>}
                </p>
                {canEdit && box === null && (
                    <Button
                        aria-label={t`Edit your comment of ${when}`}
                        className={TOUCH}
                        onClick={() => open(comment.body)}
                        ref={editButton}
                        size="sm"
                        variant="ghost"
                    >
                        {t`Edit`}
                    </Button>
                )}
            </div>
            {box === null ? (
                <>
                    <HostMarkdown commentId={comment.id} text={comment.body} />
                    {comment.bodyTruncated === true && <p className="text-muted-foreground mt-1 text-xs">{t`This comment is cut short.`}</p>}
                </>
            ) : (
                <div className="pt-1.5">
                    <CommentComposer
                        initial={box.text}
                        label={t`Edit your comment`}
                        onCancel={finish}
                        onChange={change}
                        onSubmit={async (body) => {
                            const outcome = await edit.mutateAsync({ body, commentId: comment.id, original: box.original });

                            if (outcome.status === "ok") {
                                finish();

                                return null;
                            }

                            return outcome.status === "changed"
                                ? t`This comment changed on ${hostLabel} since you opened it. Copy your text, cancel, and edit the new version.`
                                : messages.write(outcome);
                        }}
                        submitLabel={t`Save`}
                    />
                </div>
            )}
        </>
    );
};

export default CommentItem;
