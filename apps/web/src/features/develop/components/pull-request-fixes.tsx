"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import { ArrowsClockwiseIcon, WarningIcon } from "@phosphor-icons/react";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { useShownLogin } from "@/features/hiding/lib/use-shown-login";
import { focusIsLost, useReportFocusLoss } from "@/lib/focus-loss";

import type { FixKind, PullRequestProblems } from "../lib/fix-prompts";
import { buildFixPrompt, fixesFor, fixPromptLabel } from "../lib/fix-prompts";
import type { PullRequestAddress } from "../lib/use-develop";
import { usePullRequestStatus } from "../lib/use-develop";
import { useRequestWords } from "../lib/use-request-noun";
import DiscussionActions from "./discussion-actions";
import type { HostInfo } from "./host-info";

/** What the status read says of an open pull request: its problems, and the host's name for the words around an answer to one. */
type OpenProblems = PullRequestProblems & { hostLabel: string; requestNoun?: HostInfo["requestNoun"] };

const namesOf = (names: ReadonlyArray<string>, more: number): string => (more > 0 ? `${names.join(", ")} (+${String(more)})` : names.join(", "));

/** Failed reads a retry can help with; a missing connection or access is not fixed by reading again. */
const RETRYABLE = new Set(["host_error", "rate_limited"]);

/** One action in the list; it reports when it goes away holding focus (its problem was fixed while the list was open). */
const FixAction = ({ disabled, label, onClick, onFocusLost }: { disabled: boolean; label: string; onClick: () => void; onFocusLost: () => void }) => {
    const ref = useRef<HTMLButtonElement>(null);

    useReportFocusLoss(onFocusLost, ref);

    return (
        // Focusable while unavailable: a disabled button drops focus to the page.
        <Button aria-busy={disabled} disabled={disabled} focusableWhenDisabled onClick={onClick} ref={ref} size="sm" variant="outline">
            {label}
        </Button>
    );
};

/** The comments on the pull request that are still open, each with a reply and a way to settle it without leaving the chat. */
const UnresolvedComments = ({
    address,
    onChanged,
    onFocusLost,
    problems,
}: {
    address: PullRequestAddress;
    onChanged: () => void;
    onFocusLost: () => void;
    problems: OpenProblems;
}) => {
    const { t } = useLingui();
    const shownLogin = useShownLogin();
    const more = problems.unresolvedDiscussionsMore;

    return (
        <ul aria-label={t`Unresolved comments`} className="ph-no-capture border-border/50 max-h-64 space-y-3 overflow-y-auto border-l pl-2">
            {problems.unresolvedDiscussions.map((comment) => (
                <li className="space-y-1 text-xs" key={comment.id}>
                    <p className="text-muted-foreground font-mono">{shownLogin(comment.authorLogin)}</p>
                    {/* Text from the host: shown as text, never parsed as markup. */}
                    <p className="line-clamp-3 wrap-anywhere whitespace-pre-wrap">{comment.body}</p>
                    <DiscussionActions
                        address={address}
                        canReply={comment.canReply}
                        canToggle={comment.canResolve}
                        commentId={comment.commentId}
                        discussionId={comment.id}
                        hostLabel={problems.hostLabel}
                        onDone={onChanged}
                        onFocusLost={onFocusLost}
                    />
                </li>
            ))}
            {more > 0 && (
                <li className="text-muted-foreground text-xs">
                    <Plural one="# more comment is unresolved" other="# more comments are unresolved" value={more} />
                </li>
            )}
        </ul>
    );
};

interface RetryButtonProps {
    buttonRef: RefObject<HTMLButtonElement | null>;
    label: string;
    onFocusLost: () => void;
    onRetry: () => void;
    reading: boolean;
}

/** Reads again. Focusable while it reads: a disabled button drops focus to the page. */
const RetryButton = ({ buttonRef, label, onFocusLost, onRetry, reading }: RetryButtonProps) => {
    useReportFocusLoss(onFocusLost, buttonRef);

    return (
        <Button
            aria-busy={reading}
            aria-label={label}
            className="text-muted-foreground size-6"
            disabled={reading}
            focusableWhenDisabled
            onClick={onRetry}
            ref={buttonRef}
            size="icon"
            variant="ghost"
        >
            <ArrowsClockwiseIcon aria-hidden className="size-3" />
        </Button>
    );
};

interface FixesListProps {
    address: PullRequestAddress;
    chipRef: RefObject<HTMLButtonElement | null>;
    fixes: ReadonlyArray<FixKind>;
    name: string;
    onFocusLost: () => void;
    /** Reads the state again: when the list opens, and after something in it changed on the host. */
    onRead: () => void;
    problems: OpenProblems;
    /** A read is running: an action waits for it, so its prompt is built from what blocks the pull request now. */
    refreshing: boolean;
    threadId: string;
}

/** The chip and its list. Its own component, so the open state goes when the chip goes and never reopens it later. */
const FixesList = ({ address, chipRef, fixes, name, onFocusLost, onRead, problems, refreshing, threadId }: FixesListProps) => {
    const { i18n, t } = useLingui();
    const shownLogin = useShownLogin();
    const { requestNoun } = useRequestWords(problems.requestNoun);
    const [open, setOpen] = useState(false);
    const popupRef = useRef<HTMLDivElement>(null);
    const titleRef = useRef<HTMLHeadingElement>(null);
    const actionLostFocus = useRef(false);

    useReportFocusLoss(onFocusLost, chipRef, popupRef);

    // An action that went away holding focus (its problem was fixed): focus stays in the list, on its heading.
    useEffect(() => {
        if (!actionLostFocus.current) {
            return;
        }

        actionLostFocus.current = false;

        if (focusIsLost()) {
            titleRef.current?.focus();
        }
    });

    const reviewers = namesOf(
        problems.changeRequests.map((review) => shownLogin(review.authorLogin)),
        problems.changeRequestsMore,
    );
    const commenters = namesOf(
        [...new Set(problems.unresolvedDiscussions.map((comment) => shownLogin(comment.authorLogin)))],
        problems.unresolvedDiscussionsMore,
    );
    const checks = namesOf(problems.failingChecks, problems.failingChecksMore);
    const base = problems.baseBranch;
    const rows: Record<FixKind, { action: string; problems: string[] }> = {
        checks: { action: t`Fix checks`, problems: [t`Failing checks: ${checks}`] },
        conflicts: { action: t`Resolve conflicts`, problems: [t`Conflicts with ${base}`] },
        review: {
            action: t`Address review`,
            problems: [
                ...(problems.changeRequests.length > 0 ? [t`Changes requested by ${reviewers}`] : []),
                ...(problems.unresolvedDiscussions.length > 0 ? [t`Unresolved comments by ${commenters}`] : []),
                ...(problems.unresolvedDiscussionsUnread ? [t`There are more comments than were read: some may be unresolved.`] : []),
            ],
        },
    };
    const keepFocus = () => {
        actionLostFocus.current = true;
    };
    const count = fixes.length;

    return (
        <Popover
            onOpenChange={(next) => {
                setOpen(next);

                if (next) {
                    onRead();
                }
            }}
            open={open}
        >
            <PopoverTrigger
                ref={chipRef}
                render={
                    <Button aria-label={t`Problems on ${name}: ${count}`} className="text-destructive h-6 gap-1 px-1.5 text-xs" size="sm" variant="ghost" />
                }
            >
                <WarningIcon aria-hidden className="size-3" />
                <span aria-hidden>{count}</span>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-80" ref={popupRef}>
                <PopoverTitle className="text-sm font-medium outline-none" ref={titleRef} tabIndex={-1}>{t`What blocks ${name}`}</PopoverTitle>
                <p className="text-muted-foreground mt-1 text-xs">{t`Each action puts a prompt into this chat's message box. Read it, then send it yourself.`}</p>
                <ul className="mt-2 space-y-2">
                    {fixes.map((kind) => (
                        <li className="space-y-2" key={kind}>
                            <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 text-xs break-words">
                                    {rows[kind].problems.map((problem) => (
                                        <p key={problem}>{problem}</p>
                                    ))}
                                </div>
                                <FixAction
                                    disabled={refreshing}
                                    label={rows[kind].action}
                                    onClick={() => {
                                        prefillComposer(threadId, buildFixPrompt(kind, problems, i18n, requestNoun), fixPromptLabel(kind, problems, i18n));
                                        setOpen(false);
                                    }}
                                    onFocusLost={keepFocus}
                                />
                            </div>
                            {kind === "review" && problems.unresolvedDiscussions.length > 0 && (
                                <UnresolvedComments address={address} onChanged={onRead} onFocusLost={keepFocus} problems={problems} />
                            )}
                        </li>
                    ))}
                </ul>
            </PopoverContent>
        </Popover>
    );
};

/**
 * What blocks one linked open pull request (failing checks, a conflict with its base, requested changes, unresolved comments), each with
 * the action that writes a prompt for it into this thread's composer. Nothing is sent: the person reads it and sends
 * it. A comment can be answered and resolved right there. Shows nothing while the state loads, when nothing blocks the pull request, or when the host cannot be read for a
 * reason reading again does not fix (no connection, no access); a read that failed for a passing reason says so, with a
 * retry, so it never looks like a pull request with nothing in its way. Opening the list reads the state again, so an
 * action builds its prompt from what blocks the pull request now, not from a read minutes old. When a read removes the
 * focused chip, list or retry, focus moves to what replaced it, or else to `returnFocusTo` (the pull request's link).
 */
const PullRequestFixes = ({
    address,
    readStatus = true,
    returnFocusTo,
    threadId,
}: {
    address: PullRequestAddress;
    /** False when this view does not read the host for the link: the chip then shows the status it already has, if any. */
    readStatus?: boolean;
    returnFocusTo?: RefObject<HTMLElement | null>;
    threadId: string;
}) => {
    const { t } = useLingui();
    const status = usePullRequestStatus(address, threadId, readStatus);
    const { data } = status;
    const name = `${address.repository}#${String(address.number)}`;
    const chipRef = useRef<HTMLButtonElement>(null);
    const retryRef = useRef<HTMLButtonElement>(null);
    const lostFocus = useRef(false);
    const reportLost = () => {
        lostFocus.current = true;
    };

    useEffect(() => {
        if (!lostFocus.current) {
            return;
        }

        lostFocus.current = false;

        if (focusIsLost()) {
            (chipRef.current ?? retryRef.current ?? returnFocusTo?.current)?.focus();
        }
    });

    // A retry is offered only where a read is allowed: a link outside this view's read selection shows no retry for a cached
    // failure, since its retry would never read the host.
    if (readStatus && (status.isError || (data !== undefined && RETRYABLE.has(data.status)))) {
        return (
            <RetryButton
                buttonRef={retryRef}
                label={t`Could not read what blocks ${name}. Try again`}
                onFocusLost={reportLost}
                onRetry={() => {
                    void status.refetch();
                }}
                reading={status.isFetching}
            />
        );
    }

    if (data?.status !== "ok" || data.state !== "open") {
        return null;
    }

    const fixes = fixesFor(data);

    if (fixes.length === 0) {
        return null;
    }

    return (
        <FixesList
            address={address}
            chipRef={chipRef}
            fixes={fixes}
            name={name}
            onFocusLost={reportLost}
            onRead={() => {
                if (readStatus) {
                    void status.refetch();
                }
            }}
            problems={data}
            refreshing={status.isFetching}
            threadId={threadId}
        />
    );
};

export default PullRequestFixes;
