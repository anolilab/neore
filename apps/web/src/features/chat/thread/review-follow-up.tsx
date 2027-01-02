"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { describeRange } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import cn from "@neore/ui/utils/cn";
import type { Icon } from "@phosphor-icons/react";
import { CaretRightIcon, ClockIcon, FileMinusIcon, GitDiffIcon, NotePencilIcon, WarningCircleIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import DiffCommentsDraft from "@/features/chat/host/diff-comments-draft";
import { handleReviewPartKey } from "@/features/keyboard/lib/review-keys";
import type { UIMessage } from "@/lib/agent";
import { revealHidden } from "@/lib/reveal-hidden";

import type { FoundLine } from "./agent-diff-search";
import AgentDiffSearch, { foundInDiff, useDialogSearch } from "./agent-diff-search";
import { AskAboutLinesContext, useAskAboutLines } from "./ask-about-lines";
import type { ChangePlace, ChangesSinceReview, FileSinceReview, TurnSinceReview } from "./changes-since-review";
import { changesSinceReview } from "./changes-since-review";
import DiffFileNoteContext from "./diff-file-note-context";
import HostDiffViewer from "./host-diff-viewer";
import ReviewFileNote from "./review-file-note";
import ReviewKeysHint from "./review-keys-hint";
import ReviewPath from "./review-path";
import useTurnState from "./use-turn-state";

/** A file nobody changed is the one to follow up, so it alone stands out. A changed file is no more than that: the comment may still be open. */
const SINCE_LOOK: Record<FileSinceReview, { className: string; icon: Icon }> = {
    changed: { className: "text-foreground", icon: NotePencilIcon },
    gone: { className: "text-foreground", icon: FileMinusIcon },
    unrecorded: { className: "text-attention font-medium", icon: WarningCircleIcon },
    waiting: { className: "text-muted-foreground", icon: ClockIcon },
};

const SinceReview: FC<{ since: FileSinceReview }> = ({ since }) => {
    const { t } = useLingui();
    const { className, icon: Icon } = SINCE_LOOK[since];
    const text: Record<FileSinceReview, string> = {
        changed: t`Changed after the review`,
        gone: t`Deleted or moved after the review`,
        unrecorded: t`No change recorded since`,
        waiting: t`No change reported yet`,
    };

    return (
        <span className={cn("flex shrink-0 items-center gap-1.5", className)}>
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />
            {text[since]}
        </span>
    );
};

/** `focusPath` names the file a person asked for: its row takes the focus when the list is what there is to show of it. */
const TurnFiles: FC<{ files: TurnSinceReview["files"]; focusPath?: string }> = ({ files, focusPath }) => {
    const target = useRef<HTMLLIElement>(null);

    useEffect(() => {
        if (focusPath === undefined) {
            return undefined;
        }

        // After the dialog has placed the focus, as in the diff (`host-diff-viewer.tsx`).
        const frame = requestAnimationFrame(() => {
            target.current?.scrollIntoView({ block: "center" });
            target.current?.focus({ preventScroll: true });
        });

        return () => cancelAnimationFrame(frame);
    }, [focusPath]);

    return (
        <ul className="flex flex-col gap-1 text-xs">
            {files.map((file) => (
                <li
                    className="focus-visible:ring-ring flex flex-wrap items-center gap-x-2 rounded-sm outline-none focus-visible:ring-2"
                    key={file.path}
                    ref={file.path === focusPath ? target : undefined}
                    tabIndex={file.path === focusPath ? -1 : undefined}
                >
                    <ReviewPath path={file.path} />
                    <ReviewFileNote file={file} />
                </li>
            ))}
        </ul>
    );
};

/** Which reply this is, on one line. The excerpt is the agent's or the person's own text, shown as plain text. */
const TurnTitle: FC<{ id: string; turn: TurnSinceReview }> = ({ id, turn }) => {
    const { excerpt, number } = turn;

    return excerpt === undefined ? (
        <span id={id}>
            <Trans>Reply {number} after the review</Trans>
        </span>
    ) : (
        <>
            <span className="shrink-0" id={id}>
                <Trans>Reply {number}</Trans>
            </span>{" "}
            <span className="text-muted-foreground min-w-0 truncate font-normal" dir="auto" title={excerpt}>
                {excerpt}
            </span>
        </>
    );
};

interface TurnChangesProps {
    /** The file to show in this reply, when a person came for it. */
    focusPath?: string;
    /** The line a search went to, when it is in this reply. */
    found: FoundLine | undefined;
    startsOpen: boolean;
    threadId?: string;
    turn: TurnSinceReview;
}

/**
 * One reply's files and, once opened, its diff as it was when that turn ended: a long diff takes seconds to draw, so none is drawn before it
 * is asked for. The paths and the patch are the agent's text, shown as plain text.
 */
const TurnChanges: FC<TurnChangesProps> = ({ focusPath, found, startsOpen, threadId, turn }) => {
    const titleId = useId();
    const [isOpen, setIsOpen] = useState(startsOpen);
    const [wasOpened, setWasOpened] = useState(startsOpen);
    const [visited, setVisited] = useState(found);
    const { files, messageId, patch } = turn;

    // Opened by each visit of the search, and not held open: it can be closed again.
    if (found !== visited) {
        setVisited(found);

        if (found !== undefined) {
            setIsOpen(true);
            setWasOpened(true);
        }
    }

    if (patch === undefined) {
        return (
            <section aria-labelledby={titleId} className="flex flex-col gap-2" data-review-part="">
                <h3 className="flex min-w-0 gap-2 text-sm font-medium">
                    <TurnTitle id={titleId} turn={turn} />
                </h3>
                <TurnFiles files={files} focusPath={focusPath} />
                <p className="text-muted-foreground text-xs">
                    <Trans>The diff of this reply is not available. Its files and their line counts are shown.</Trans>
                </p>
            </section>
        );
    }

    // A read-only diff is one block with no header for each file, so its files stay listed above it.
    const hasFileHeaders = threadId !== undefined;

    return (
        <Collapsible
            aria-labelledby={titleId}
            className="flex flex-col gap-2"
            data-review-part=""
            onOpenChange={(open) => {
                setIsOpen(open);
                setWasOpened(true);
            }}
            open={isOpen}
            render={<section />}
        >
            <h3 className="text-sm font-medium">
                <CollapsibleTrigger
                    className="focus-visible:ring-ring flex w-full min-w-0 items-center gap-2 rounded-md py-1 text-start outline-none focus-visible:ring-2"
                    data-review-part-toggle=""
                >
                    <CaretRightIcon
                        aria-hidden="true"
                        className={cn("size-4 shrink-0 transition-transform motion-reduce:transition-none", isOpen ? "rotate-90" : "rtl:rotate-180")}
                    />
                    <TurnTitle id={titleId} turn={turn} />
                </CollapsibleTrigger>
            </h3>
            {!(isOpen && hasFileHeaders) && <TurnFiles files={files} focusPath={hasFileHeaders ? undefined : focusPath} />}
            {/* Only hidden when closed again: a comment being written in it is kept. */}
            <CollapsibleContent keepMounted={wasOpened}>
                <DiffFileNoteContext value={files}>
                    <HostDiffViewer
                        comment={hasFileHeaders ? { messageId, threadId } : undefined}
                        diffKey={messageId}
                        focusPath={hasFileHeaders ? focusPath : undefined}
                        found={found}
                        isPart
                        patch={patch}
                    />
                </DiffFileNoteContext>
            </CollapsibleContent>
        </Collapsible>
    );
};

interface CommentRowProps {
    comment: ChangesSinceReview["comments"][number];
    id: string;
    onOpen: (button: HTMLButtonElement, change: ChangePlace) => void;
}

/** One comment and what is recorded of its file since. A file a later reply wrote opens there: the whole row can be clicked, one button in it says so. */
const CommentRow: FC<CommentRowProps> = ({ comment, id, onOpen }) => {
    const { t } = useLingui();
    const { change, path, since, text } = comment;
    const range = comment.range && describeRange(comment.range, t`removed`);
    const shown = revealHidden(path).text;
    const place = range === undefined ? shown : `${shown}:${range}`;

    return (
        <li
            className={cn(
                "flex flex-col gap-1 px-3 py-1.5 text-xs @md:flex-row @md:items-center @md:justify-between @md:gap-3",
                change && "hover:bg-accent/50 relative",
            )}
        >
            <span className="min-w-0">
                {change ? (
                    <button
                        aria-describedby={id}
                        aria-haspopup="dialog"
                        aria-label={t`Open the change to ${place}`}
                        className="focus-visible:after:ring-ring flex max-w-full cursor-pointer outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
                        onClick={(event) => onOpen(event.currentTarget, change)}
                        type="button"
                    >
                        <ReviewPath path={path} range={range} />
                    </button>
                ) : (
                    <ReviewPath path={path} range={range} />
                )}
                <span className="text-muted-foreground block w-fit max-w-full truncate" dir="auto" id={id}>
                    {text}
                </span>
            </span>
            <SinceReview since={since} />
        </li>
    );
};

/**
 * Under a review sent to a coding agent: for each comment, whether a later reply changed its file, and the later replies' diffs. A row
 * mounts it only for a message that starts like a review, because it follows the message list.
 */
const ReviewFollowUp: FC<{ isLast?: boolean; message: UIMessage }> = ({ isLast = false, message }) => {
    const { t } = useLingui();
    const { isStreaming, messages } = useChatMessages();
    const { thread, threadId } = useChatThread();
    const { data: sessionData } = useAuthSession();
    const turnState = useTurnState(threadId, messages.at(-1)?.id, isStreaming);
    const [isOpen, setIsOpen] = useState(false);
    // The change a comment's row asked for; none when the dialog was opened for all of them.
    const [asked, setAsked] = useState<ChangePlace | undefined>();
    const { closeDialog, onOpenChange, search } = useDialogSearch(setIsOpen);
    const { ask, isAsking, onOpenChangeComplete } = useAskAboutLines(threadId, closeDialog);
    const [diffs, setDiffs] = useState<HTMLDivElement | null>(null);
    const opener = useRef<HTMLButtonElement>(null);
    const rowsId = useId();
    const keysId = useId();
    const changes = useMemo(() => changesSinceReview(messages, message.id, turnState), [message.id, messages, turnState]);

    const searched = useMemo(
        () => changes?.turns.flatMap(({ messageId, number, patch }) => (patch === undefined ? [] : [{ diffKey: messageId, patch, reply: number }])) ?? [],
        [changes],
    );

    // Someone the chat is shared with is not told that a computer runs it; a recorded change, which they are sent, says the same.
    if (!changes || (thread?.runner !== "host" && changes.turns.length === 0)) {
        return null;
    }

    // As on the replies themselves (`host-changes-of-thread.tsx`): only the owner comments, anyone else reads.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;
    const commentThreadId = isOwner ? threadId : undefined;
    const { comments, files, isOpen: canStillChange, turns } = changes;
    const { changed, commented } = files;
    const startsOpen = asked?.messageId ?? turns.find((turn) => turn.patch !== undefined)?.messageId;
    const openAt = (button: HTMLButtonElement, change?: ChangePlace): void => {
        opener.current = button;
        setAsked(change);
        setIsOpen(true);
    };

    return (
        // A group, not a landmark: every review can have one.
        <div
            aria-label={t`Changes since this review`}
            className={cn(
                "ph-no-capture not-prose @container mx-auto w-full max-w-(--thread-max-width) pb-[calc(var(--density-message-gap)+2rem)]",
                // It belongs to the message above: it takes back the gap that message leaves for the next one (the last leaves none).
                !isLast && "-mt-(--density-message-gap)",
            )}
            role="group"
        >
            <div className="surface-raised overflow-hidden rounded-xl text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                    <div className="min-w-0">
                        <p className="font-medium">
                            <Trans>Changes since this review</Trans>
                        </p>
                        <p className="text-muted-foreground text-xs">
                            {canStillChange ? (
                                <Plural
                                    one={`${changed} of # commented file changed so far`}
                                    other={`${changed} of # commented files changed so far`}
                                    value={commented}
                                />
                            ) : (
                                <Plural one={`${changed} of # commented file changed`} other={`${changed} of # commented files changed`} value={commented} />
                            )}
                        </p>
                    </div>
                    {turns.length > 0 && (
                        <Button aria-haspopup="dialog" onClick={(event) => openAt(event.currentTarget)} size="sm" type="button" variant="outline">
                            <GitDiffIcon aria-hidden="true" className="size-4" />
                            <Trans>Open later changes</Trans>
                        </Button>
                    )}
                </div>
                <ul className="border-border/50 divide-border/50 divide-y border-t">
                    {comments.map((comment, index) => (
                        // eslint-disable-next-line react-x/no-array-index-key -- a sent message's comments never change, and two can be identical
                        <CommentRow comment={comment} id={`${rowsId}-${String(index)}`} key={index} onOpen={openAt} />
                    ))}
                </ul>
            </div>
            <Dialog onOpenChangeComplete={onOpenChangeComplete} onOpenChangeWithDetails={onOpenChange} open={isOpen}>
                <DialogContent className="ph-no-capture max-w-3xl" finalFocus={() => !isAsking() && opener.current}>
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
                        <div onKeyDown={handleReviewPartKey} role="presentation">
                            <div aria-describedby={keysId} aria-label={t`Changed files`} className="flex flex-col gap-6" ref={setDiffs} role="group">
                                <ReviewKeysHint id={keysId} />
                                {searched.length > 0 && (
                                    <AgentDiffSearch
                                        container={diffs}
                                        diffs={searched}
                                        isCommentable={commentThreadId !== undefined}
                                        missingReplies={turns.length - searched.length}
                                        search={search}
                                    />
                                )}
                                <AskAboutLinesContext value={ask}>
                                    {turns.map((turn) => (
                                        <TurnChanges
                                            focusPath={asked?.messageId === turn.messageId ? asked.path : undefined}
                                            found={foundInDiff(search.found, turn.messageId)}
                                            key={turn.messageId}
                                            startsOpen={turn.messageId === startsOpen}
                                            threadId={commentThreadId}
                                            turn={turn}
                                        />
                                    ))}
                                </AskAboutLinesContext>
                            </div>
                        </div>
                        {commentThreadId !== undefined && <DiffCommentsDraft threadId={commentThreadId} />}
                    </DialogPanel>
                </DialogContent>
            </Dialog>
        </div>
    );
};

export default ReviewFollowUp;
