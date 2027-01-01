"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import cn from "@neore/ui/utils/cn";
import { CaretDownIcon, CaretRightIcon, ChatCircleTextIcon, InfoIcon, RobotIcon, WarningCircleIcon, WarningIcon } from "@phosphor-icons/react";
import { useEffect, useId, useRef } from "react";

import { useShownLogin } from "@/features/hiding/lib/use-shown-login";

import type { DismissReason, HostMoves, Row } from "../lib/findings";
import { canClose, canDismiss, canReplyTo, topCommentOf } from "../lib/findings";
import { shortSha } from "../lib/format";
import { useKeptText } from "../lib/kept-text";
import { TOUCH } from "../lib/touch";
import type { CodeSource } from "../lib/use-code-source";
import type { PullRequestAddress } from "../lib/use-develop";
import type { FailureView, Notice } from "../lib/use-finding-moves";
import { severityWordOf, useSeverityWords } from "../lib/use-finding-words";
import { useReviewActions } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import CommentComposer from "./comment-composer";
import CommentItem from "./comment-item";
import FindingCode from "./finding-code";
import DismissForm from "./finding-dismiss";

const Icon = ({ row }: { row: Row }) => {
    const className = "mt-0.5 size-4 shrink-0";

    switch (row.severity) {
        case "minor": {
            return <InfoIcon aria-hidden className={cn(className, "text-muted-foreground")} />;
        }
        case "must_fix": {
            return <WarningCircleIcon aria-hidden className={cn(className, "text-destructive")} weight="fill" />;
        }
        case "should_fix": {
            return <WarningIcon aria-hidden className={cn(className, "text-warning-foreground")} />;
        }
        default: {
            return row.kind === "finding" ? (
                <InfoIcon aria-hidden className={cn(className, "text-muted-foreground")} />
            ) : (
                <ChatCircleTextIcon aria-hidden className={cn(className, "text-muted-foreground")} />
            );
        }
    }
};

/** Path and line, or "On the whole change". */
export const usePlaceText = () => {
    const { t } = useLingui();

    return (row: Row): string => {
        const { line, path, startLine } = row.place;

        if (path === null) {
            return t`On the whole change`;
        }

        if (line === null) {
            return path;
        }

        return startLine === null || startLine === line ? `${path}:${String(line)}` : `${path}:${String(startLine)}–${String(line)}`;
    };
};

/** Who wrote it: Neore, or the login, with Bot as a word. */
export const Who = ({ row }: { row: Row }) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();

    if (row.author.kind === "neore") {
        return <>{t`Neore`}</>;
    }

    return (
        <>
            {shownLogin(row.author.login)}
            {row.author.isBot && (
                <>
                    {" "}
                    <Badge variant="outline">{t`Bot`}</Badge>
                </>
            )}
        </>
    );
};

/** One row of the open shelf: what it is on one line, and opened, its text, its code and what can be done about it. */
const FindingItem = ({
    address,
    capabilities,
    code,
    current,
    dismissPending,
    dismissing,
    drawsCards,
    failure,
    fixPending,
    hostLabel,
    moves,
    notice,
    onAddToReview,
    onCancelDismiss,
    onClose,
    onDismiss,
    onFix,
    onStartDismiss,
    onToggle,
    open,
    replyWanted,
    row,
}: {
    address: PullRequestAddress;
    capabilities: HostCapabilityReportInput;
    code: CodeSource;
    /** The one row the keys act on when focus is on the panel, marked for the eye and for a screen reader. */
    current: boolean;
    dismissing: boolean;
    dismissPending: boolean;
    /** What hangs off the lines of this row's code is drawn here, not under another open row that holds the same hunk. */
    drawsCards: boolean;
    failure: FailureView | null;
    fixPending: boolean;
    hostLabel: string;
    moves: HostMoves;
    notice: Notice | null;
    /** `undefined` where the finding cannot be put into the review. */
    onAddToReview: (() => void) | undefined;
    onCancelDismiss: () => void;
    onClose: () => void;
    onDismiss: (reason: DismissReason, note: string) => void;
    onFix: () => void;
    onStartDismiss: () => void;
    onToggle: () => void;
    open: boolean;
    /** Counts up when R asks for a reply on this row. */
    replyWanted: number;
    row: Row;
}) => {
    const { t } = useLingui();
    const words = useSeverityWords();
    const placeText = usePlaceText()(row);
    const detailId = useId();
    const messages = useReviewMessages(hostLabel);
    const actions = useReviewActions(address);
    const reply = useKeptText(`reply:${row.id}`);
    const seen = useRef(replyWanted);
    const head = useRef<HTMLButtonElement>(null);
    const comments = (row.thread ?? row.discussion)?.comments ?? [];
    const top = topCommentOf(row);
    const canReply = canReplyTo(row, moves);
    const isPosted = row.standing.kind === "posted";
    const holdsReason = isPosted || failure?.notClosed === true;
    const isAdded = row.finding?.inReview === true;
    // An answer of yes is said only while the review draft still holds the comment: a deleted one leaves no stale word behind.
    const noticeText = notice === null || (notice.kind === "added" && !isAdded) ? "" : notice.text;
    const cancelDismiss = () => {
        onCancelDismiss();
        head.current?.focus();
    };

    useEffect(() => {
        if (replyWanted === seen.current) {
            return;
        }

        seen.current = replyWanted;

        if (canReply && open) {
            reply.open();
        }
    });

    return (
        <li className="list-none" data-finding-row={row.key}>
            <button
                aria-controls={detailId}
                aria-current={current ? "true" : undefined}
                aria-expanded={open}
                className={cn(
                    "hover:bg-foreground/5 focus-visible:ring-ring flex w-full items-start gap-3 rounded-lg px-4 py-3 text-start outline-none focus-visible:ring-2",
                    current && "border-primary border-s-2",
                )}
                id={`finding-row-${row.key}`}
                onClick={onToggle}
                ref={head}
                type="button"
            >
                <Icon row={row} />
                <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-medium break-words">{row.title}</span>
                        {row.arrival === "new" && <Badge variant="secondary">{t`New`}</Badge>}
                        {row.arrival === "late" && <Badge variant="secondary">{t`Seen only now`}</Badge>}
                    </span>
                    <span className="text-muted-foreground block text-xs break-words">
                        <span className={cn(row.severity === "must_fix" && "text-destructive font-medium")}>{severityWordOf(row, words)}</span>
                        {" · "}
                        <span className="font-mono">{placeText}</span>
                        {" · "}
                        <Who row={row} />
                    </span>
                    {row.notReadSince !== null && (
                        <span className="text-muted-foreground block text-xs">{t`not read again since ${shortSha(row.notReadSince)}`}</span>
                    )}
                </span>
                {open ? (
                    <CaretDownIcon aria-hidden className="text-muted-foreground mt-1 size-4 shrink-0" />
                ) : (
                    <CaretRightIcon aria-hidden className="text-muted-foreground mt-1 size-4 shrink-0" />
                )}
            </button>
            {open && (
                <div className="space-y-3 px-4 ps-11 pb-4" id={detailId}>
                    {row.finding !== undefined && row.finding.body !== "" && (
                        <p className="max-w-[72ch] text-sm break-words whitespace-pre-wrap">{row.finding.body}</p>
                    )}
                    {comments.length > 0 && (
                        <ul className="divide-border/50 divide-y text-sm">
                            {comments.map((comment) => (
                                <li className="py-2 first:pt-0 last:pb-0" key={comment.id}>
                                    <CommentItem address={address} capabilities={capabilities} comment={comment} hostLabel={hostLabel} />
                                </li>
                            ))}
                        </ul>
                    )}
                    {row.thread?.commentsComplete === false && (
                        <p className="text-muted-foreground text-xs">{t`Only the first comments of this thread were read.`}</p>
                    )}
                    <FindingCode draws={drawsCards} row={row} source={code} />
                    {holdsReason && (
                        <div className="space-y-2 text-sm">
                            <p>{t`Your reason is posted, the thread is still open.`}</p>
                            {failure !== null && (
                                <p className="text-destructive" role="alert">
                                    {failure.text}
                                </p>
                            )}
                            {canClose(row, moves) && (
                                <Button
                                    className={TOUCH}
                                    disabled={dismissPending}
                                    focusableWhenDisabled
                                    onClick={onClose}
                                    size="sm"
                                    type="button"
                                    variant="outline"
                                >
                                    {t`Close the thread`}
                                </Button>
                            )}
                        </div>
                    )}
                    {failure !== null && !holdsReason && (
                        <p className="text-destructive text-sm" role="alert">
                            {failure.text}
                        </p>
                    )}
                    {/* repo-rule-disable-next-line live-region-mounted-with-its-message -- mounted with the opened row, before any message: the row is what opens */}
                    <p className="text-sm empty:hidden" role="status">
                        {noticeText}
                    </p>
                    {dismissing && (
                        <DismissForm
                            hostLabel={hostLabel}
                            kind={row.kind === "finding" ? "finding" : "thread"}
                            onCancel={cancelDismiss}
                            onSubmit={onDismiss}
                            pending={dismissPending}
                        />
                    )}
                    {!dismissing && canReply && reply.box !== null && top !== undefined && (
                        <CommentComposer
                            initial={reply.box.text}
                            label={t`Reply`}
                            onCancel={() => {
                                reply.close();
                                head.current?.focus();
                            }}
                            onChange={reply.change}
                            onSubmit={async (body) => {
                                const outcome = await actions.reply.mutateAsync({ body, commentId: top.id });

                                if (outcome.status === "ok") {
                                    reply.close();

                                    return null;
                                }

                                return messages.write(outcome);
                            }}
                            submitLabel={t`Send reply now`}
                        />
                    )}
                    {!dismissing && (!canReply || reply.box === null) && (
                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                aria-keyshortcuts="F"
                                className={TOUCH}
                                disabled={fixPending}
                                focusableWhenDisabled
                                onClick={onFix}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                <RobotIcon aria-hidden />
                                {t`Fix with an agent`}
                                <Kbd aria-hidden>F</Kbd>
                            </Button>
                            {canReply && (
                                <Button aria-keyshortcuts="R" className={TOUCH} onClick={() => reply.open()} size="sm" type="button" variant="outline">
                                    {t`Reply`}
                                    <Kbd aria-hidden>R</Kbd>
                                </Button>
                            )}
                            {canDismiss(row, moves) && (
                                <Button aria-keyshortcuts="D" className={TOUCH} onClick={onStartDismiss} size="sm" type="button" variant="ghost">
                                    {t`Dismiss…`}
                                    <Kbd aria-hidden>D</Kbd>
                                </Button>
                            )}
                            {onAddToReview !== undefined && (
                                <Button className={TOUCH} onClick={onAddToReview} size="sm" type="button" variant="ghost">
                                    {t`Add to my review`}
                                </Button>
                            )}
                        </div>
                    )}
                    {isAdded && notice?.kind !== "added" && (
                        <p className="text-muted-foreground text-xs">{t`Added to your review. Nothing is posted until you submit the review.`}</p>
                    )}
                </div>
            )}
        </li>
    );
};

export default FindingItem;
