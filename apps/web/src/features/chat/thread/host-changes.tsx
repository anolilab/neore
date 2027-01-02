"use client";

import { Plural, Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { ChatCircleDotsIcon, GitDiffIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { BlockUndoProvider } from "@/features/chat/checkpoints/block-undo";
import DiffCommentForm from "@/features/chat/host/diff-comment-form";
import DiffCommentsDraft from "@/features/chat/host/diff-comments-draft";
import { useDiffCommentStore, useDiffDraftFull } from "@/features/chat/host/diff-comments-store";
import { boxKey, useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import type { UIMessage } from "@/lib/agent";
import { revealHidden } from "@/lib/reveal-hidden";
import { TOUCH_TARGET } from "@/lib/touch-target";

import { useDialogSearch } from "./agent-diff-search";
import { AskAboutLinesContext, useAskAboutLines } from "./ask-about-lines";
import HostDiffViewer from "./host-diff-viewer";
import ReviewPath from "./review-path";
import { turnDiffChannel } from "./turn-diff-request";

type HostChangesData = NonNullable<UIMessage["hostChanges"]>;

interface HostChangesProps {
    changes: HostChangesData;
    /** The reply these changes belong to; with `threadId`, it makes the diff and the files commentable. */
    messageId?: string;
    /** The reply's id for whoever reads it, commenting or not: a file name in it can ask for its diff. */
    replyId?: string;
    threadId?: string;
}

/**
 * What a host-run turn wrote: the files with their line counts, and the patch as it was at the end of that turn.
 * The patch is the agent's text, so it is shown as plain text, never as Markdown. Given a thread, a person can comment
 * on lines of the diff, or on a whole file (the only choice when the diff was too large to keep), and send the
 * comments to the agent (`features/chat/host/diff-comments-draft.tsx`).
 */
const HostChanges: FC<HostChangesProps> = ({ changes, messageId, replyId, threadId }) => {
    const { t } = useLingui();
    const [open, setOpen] = useState(false);
    const [focusPath, setFocusPath] = useState<string | undefined>();
    const { closeDialog, onOpenChange, search } = useDialogSearch(setOpen);
    const { ask, isAsking, onOpenChangeComplete } = useAskAboutLines(threadId, closeDialog);
    const { files, patch } = changes;
    const hasPatch = typeof patch === "string";

    // A file name in the reply asks for that file's part of the diff (`reply-file-link.tsx`).
    useEffect(
        () =>
            hasPatch && replyId !== undefined
                ? turnDiffChannel.consume(
                      ({ path }) => {
                          setFocusPath(path);
                          setOpen(true);
                      },
                      (request) => request.messageId === replyId,
                  )
                : undefined,
        [hasPatch, replyId],
    );
    const added = files.reduce((sum, file) => sum + file.added, 0);
    const removed = files.reduce((sum, file) => sum + file.removed, 0);
    const commentable = threadId !== undefined && messageId !== undefined;
    const full = useDiffDraftFull(threadId ?? "");
    // The button that opened each file's comment box: closing the box hands keyboard focus back to it.
    const openers = useRef(new Map<string, HTMLButtonElement>());

    const rowBox = (path: string): string => boxKey(threadId ?? "", messageId ?? "", "row", path);
    const commenting = useUnfinishedCommentsStore(
        useShallow((state) => files.map(({ path }) => path).filter((path) => state.boxes[rowBox(path)] !== undefined)),
    );

    const closeComment = (path: string): void => {
        useUnfinishedCommentsStore.getState().close(rowBox(path));
        openers.current.get(path)?.focus();
    };

    return (
        // A group, not a landmark: every reply can have one.
        <div
            aria-label={t`Files changed by this turn`}
            className="ph-no-capture not-prose surface-raised my-2 overflow-hidden rounded-xl text-sm"
            data-testid="host-changes"
            role="group"
        >
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <p className="font-medium">
                    <Plural one="# file changed" other="# files changed" value={files.length} />{" "}
                    <span dir="ltr">
                        <span className="text-success-foreground">+{added}</span> <span className="text-destructive">−{removed}</span>
                    </span>
                </p>
                {typeof patch === "string" && (
                    <Button
                        onClick={() => {
                            setFocusPath(undefined);
                            setOpen(true);
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                    >
                        <GitDiffIcon aria-hidden="true" className="size-4" />
                        <Trans>Open diff</Trans>
                    </Button>
                )}
            </div>
            <ul className="border-border/50 divide-border/50 divide-y border-t">
                {files.map((file) => (
                    <li key={file.path}>
                        <div className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs">
                            <ReviewPath path={file.path} />
                            <span className="flex shrink-0 items-center gap-2 font-mono">
                                <span dir="ltr">
                                    <span className="text-success-foreground">+{file.added}</span> <span className="text-destructive">−{file.removed}</span>
                                </span>
                                {commentable && (
                                    <Button
                                        aria-expanded={commenting.includes(file.path)}
                                        aria-label={t`Comment on ${revealHidden(file.path).text}`}
                                        className={TOUCH_TARGET}
                                        onClick={() => {
                                            const { boxes, close, open: openBox } = useUnfinishedCommentsStore.getState();
                                            const box = rowBox(file.path);

                                            // A box with text in it stays, and takes the focus.
                                            if (boxes[box]?.text.trim() === "") {
                                                close(box);
                                            } else {
                                                openBox(box);
                                            }
                                        }}
                                        ref={(element) => {
                                            if (element) {
                                                openers.current.set(file.path, element);
                                            } else {
                                                openers.current.delete(file.path);
                                            }
                                        }}
                                        size="icon-sm"
                                        type="button"
                                        variant="ghost"
                                    >
                                        <ChatCircleDotsIcon aria-hidden="true" className="size-4" />
                                    </Button>
                                )}
                            </span>
                        </div>
                        {commentable && commenting.includes(file.path) && (
                            <DiffCommentForm
                                box={rowBox(file.path)}
                                full={full}
                                label={t`Comment on the whole file ${revealHidden(file.path).text}`}
                                onCancel={() => closeComment(file.path)}
                                onSubmit={(text) => {
                                    const stored = useDiffCommentStore.getState().add(threadId, { messageId, path: file.path, text });

                                    if (stored) {
                                        closeComment(file.path);
                                    }

                                    return stored;
                                }}
                            />
                        )}
                    </li>
                ))}
            </ul>
            {typeof patch === "object" && (
                <p className="text-muted-foreground border-border border-t px-3 py-2 text-xs">
                    <Trans>The diff is too large to keep. The files and their line counts are shown.</Trans>
                </p>
            )}
            {typeof patch === "string" && (
                <Dialog onOpenChangeComplete={onOpenChangeComplete} onOpenChangeWithDetails={onOpenChange} open={open}>
                    <DialogContent className="ph-no-capture max-w-3xl" finalFocus={() => !isAsking()}>
                        <DialogHeader>
                            <DialogTitle>
                                <Trans>Changes in this turn</Trans>
                            </DialogTitle>
                            <DialogDescription>
                                <Trans>The diff as it was when the turn ended. Later edits to these files are not part of it.</Trans>
                            </DialogDescription>
                        </DialogHeader>
                        <DialogPanel>
                            <AskAboutLinesContext value={ask}>
                                {commentable ? (
                                    <BlockUndoProvider changes={changes} messageId={messageId} threadId={threadId}>
                                        <HostDiffViewer comment={{ messageId, threadId }} focusPath={focusPath} patch={patch} search={search} />
                                    </BlockUndoProvider>
                                ) : (
                                    <HostDiffViewer focusPath={focusPath} patch={patch} search={search} />
                                )}
                            </AskAboutLinesContext>
                            {commentable && <DiffCommentsDraft threadId={threadId} />}
                        </DialogPanel>
                    </DialogContent>
                </Dialog>
            )}
        </div>
    );
};

export default HostChanges;
