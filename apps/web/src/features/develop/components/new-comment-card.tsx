"use client";

import { useLingui } from "@lingui/react/macro";
import { StatusMessage } from "@neore/ui/components/status-message";
import { useCallback, useRef, useSyncExternalStore } from "react";

import type { PullRequestAddress } from "../lib/use-develop";
import { useDraftMutations } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import { ComposerForm, useSaveFailedMessage } from "./comment-composer";
import type { NewCommentStore } from "./new-comment-session";

const subscribeOnline = (listener: () => void) => {
    globalThis.addEventListener("online", listener);
    globalThis.addEventListener("offline", listener);

    return () => {
        globalThis.removeEventListener("online", listener);
        globalThis.removeEventListener("offline", listener);
    };
};

const readOnline = (): boolean => navigator.onLine;

/** The new comment being written on one file, `undefined` while there is none. */
export const useNewComment = (store: NewCommentStore, path: string) => {
    const read = useCallback(() => store.get(path), [store, path]);

    return useSyncExternalStore(store.subscribe, read, read);
};

/** Where the new comment on one file is, without its text: typing does not change it, so a diff reading only this is not drawn again by it. */
export const useNewCommentPlace = (store: NewCommentStore, path: string) => {
    const read = useCallback(() => store.getPlace(path), [store, path]);

    return useSyncExternalStore(store.subscribe, read, read);
};

/** Every new comment being written, one per file. */
export const useNewComments = (store: NewCommentStore) => useSyncExternalStore(store.subscribe, store.getAll, store.getAll);

/**
 * The form of a new comment, wherever it is shown (under its line, or apart). Its text, pending save and error are the session's, so
 * the form can be drawn again elsewhere without losing them, and a second submit is refused while the first is saving.
 * `commitId` is the revision the comment is saved against.
 */
const NewCommentCard = ({
    address,
    base,
    baseSha,
    commitId,
    currentBase,
    currentBaseSha,
    currentHead,
    draftCommitId,
    hostLabel,
    label,
    onDismiss,
    path,
    stale = false,
    store,
    submitLabel,
}: {
    address: PullRequestAddress;
    /** The base branch the diff the comment is saved from was compared with. */
    base: string;
    /** The base commit the diff the comment is saved from was verified at. */
    baseSha: string | undefined;
    commitId: string;
    /** The pull request's current base branch: an old-side comment written against another one is not sent, as the host is told no base. */
    currentBase: string;
    /** The pull request's current base commit, when the detail names it. */
    currentBaseSha: string | undefined;
    /** The pull request's current head. */
    currentHead: string;
    /** The commit the review draft holds its comments at, `undefined` while there is no draft: a comment on another commit would be refused. */
    draftCommitId: string | undefined;
    hostLabel: string;
    label: string;
    /** Called as the form is dismissed with Cancel, to hand keyboard focus to a control that stays. */
    onDismiss?: () => void;
    path: string;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: nothing is saved from it. */
    stale?: boolean;
    store: NewCommentStore;
    submitLabel: string;
}) => {
    const { t } = useLingui();
    const failedMessage = useSaveFailedMessage();
    const messages = useReviewMessages(hostLabel);
    const { mutateAsync: saveComment } = useDraftMutations().saveComment;
    const session = useNewComment(store, path);
    const online = useSyncExternalStore(subscribeOnline, readOnline, () => true);
    // Set once Cancel has handed focus on, so the editor going does not do it a second time.
    const dismissed = useRef(false);

    if (session === undefined) {
        return null;
    }

    const { line, side, startLine } = session;

    return (
        <>
            <StatusMessage className="text-muted-foreground mb-1 text-xs">
                {!online && t`You are offline. This comment is kept only until you reload the page.`}
            </StatusMessage>
            <ComposerForm
                body={session.text}
                error={session.error}
                label={label}
                onBodyChange={(next) => {
                    store.change(path, next);
                }}
                onCancel={() => {
                    store.close(path);
                    dismissed.current = true;
                    onDismiss?.();
                }}
                onRelease={(control) => {
                    store.keepFocus(path, control);

                    // The editor went (saved or cancelled) while it held focus: only then does focus go to a control that stays.
                    if (store.get(path) === undefined && !dismissed.current) {
                        onDismiss?.();
                    }
                }}
                onSubmit={() => {
                    void store.submit(
                        path,
                        async (body) => {
                            // A page that may be out of date is not a place to pin the review to a commit, nor to save a line number from.
                            if (stale) {
                                return t`This page may be out of date, so the comment was not added. Reload it and try again.`;
                            }

                            // The first comment of a draft fixes its commit, and the host then refuses comments on any other: a comment from an
                            // earlier revision must not become that first comment while the current head is another one.
                            if (commitId !== currentHead && draftCommitId !== commitId) {
                                return t`This comment was written on an earlier revision, and your review is on another one. Copy its text and comment again on the current diff.`;
                            }

                            // The host takes a line number and a commit, not a base branch: after a retarget a line number could land on other code, or in no hunk.
                            if (base !== currentBase || baseSha !== currentBaseSha) {
                                return t`This comment was written against another base branch, so its line may not be in the current diff and it cannot be added here. Copy its text and comment again on the current diff.`;
                            }

                            const outcome = await saveComment({ ...address, body, commitId, line, path, side, startLine });

                            if (outcome.status !== "ok") {
                                return messages.edit(outcome.status);
                            }

                            // The comment is known by the id the host gave it, with the base it was written against.
                            store.recordSaved(outcome.commentId, base, baseSha);

                            return null;
                        },
                        failedMessage,
                    );
                }}
                pending={session.pending}
                submitLabel={submitLabel}
                takeFocus={() => store.takeFocus(path)}
            />
        </>
    );
};

export default NewCommentCard;
