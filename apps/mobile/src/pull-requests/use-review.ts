import type { PullRequestRef, ReviewVerdict } from "@neore/backend/source-control/types";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useLive } from "@/lib/use-live";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { PullRequestSnapshot } from "./pull-requests-api";
import { comparisonOf } from "./pull-requests-api";
import type { CommentPlace, DraftEdit, ReviewDraft } from "./review-api";
import { deleteComment, discardReview, readDraft, saveComment, saveReview, submitReview, watchDraft } from "./review-api";
import { savedComment, submitWords } from "./review-rules";
import { reviewText } from "./review-text";
import { pullRequestText } from "./text";
import { unsavedText } from "./unsaved-text";

/** The comment being typed. Held by the screen, so a refresh of the diff under it does not take the text away. */
export interface Composer {
    body: string;
    /** Why the last save did not go through; the text stays. */
    error: string | undefined;
    place: CommentPlace;
    /** The text of a new comment whose save got no answer: it may be in the draft already, so the next save looks there first. */
    sentBody?: string;
}

export interface ReviewState {
    /** Closes the box; its text comes back when a comment is written on the same line again. */
    closeComposer: () => void;
    composer: Composer | undefined;
    discard: (confirmed: ReviewDraft) => Promise<void>;
    /** Closes the box and drops its text. */
    discardComposer: () => void;
    /** The stored draft, `null` when there is none, `undefined` until the server has answered. */
    draft: ReviewDraft | null | undefined;
    /** The server refused the draft: there is nothing to write on. */
    hasLoadError: boolean;
    /** A write is out: every other one waits for it. */
    isBusy: boolean;
    isSubmitting: boolean;
    notice: string | undefined;
    openComposer: (place: CommentPlace, body: string) => void;
    remove: (commentId: string) => Promise<void>;
    saveComposer: () => Promise<void>;
    saveSummary: (snapshot: PullRequestSnapshot) => Promise<void>;
    setSummary: (text: string) => void;
    setVerdict: (snapshot: PullRequestSnapshot, verdict: ReviewVerdict) => Promise<void>;
    submit: (snapshot: PullRequestSnapshot) => Promise<void>;
    summary: string;
    typeComment: (body: string) => void;
}

/** A summary this screen stored, over the live answer it had then: shown until the live draft has caught up with it. */
interface Stored {
    draftId: string | undefined;
    over: ReadonlyArray<ReviewDraft | null> | undefined;
    revision: number;
    text: string;
}

/**
 * Whether the live answer is still from before a save made here: no newer one came, or an older revision of that same draft did. A
 * newer answer with no draft is not behind: it was submitted or discarded, here or on the web, and its summary went with it.
 */
const isBehind = (rows: ReadonlyArray<ReviewDraft | null> | undefined, stored: Stored): boolean => {
    const draft = rows?.[0];

    return rows === stored.over || (draft?.id !== undefined && draft.id === stored.draftId && draft.revision < stored.revision);
};

/**
 * The review of one pull request: the server's draft, live, and its writes, one at a time. Nothing is written to the Git host before
 * `submit`, which posts what is STORED, once, after the text on screen has been stored.
 */
export const useReview = (address: PullRequestRef, host: string, headSha: string | undefined, onSubmitted: () => void): ReviewState => {
    const userId = useAuth().user?.id;
    const control = useWriteControl("manage");
    const boxes = `${userId ?? ""}:${address.repository}#${String(address.number)}`;
    const summaryBox = `${boxes}:summary`;
    const commentBox = ({ commentId, line, path, side }: CommentPlace): string => `${boxes}:comment:${commentId ?? `${side}:${String(line)}:${path}`}`;
    const { error: loadError, rows } = useLive<ReviewDraft | null>(
        (onRows, onError) => watchDraft(getClient(), address, (draft) => onRows([draft]), onError),
        `review-draft:${address.repository}#${address.number}`,
    );
    const draft = rows?.[0];
    const [composer, setComposer] = useState<Composer | undefined>();
    const [notice, setNotice] = useState<string | undefined>();
    const [out, setOut] = useState<"edit" | "submit" | undefined>();
    // What is being typed, `undefined` while the box shows the stored summary and so follows an edit made on the web.
    const [typed, setTyped] = useState(() => unsavedText.get(summaryBox));
    const [stored, setStored] = useState<Stored | undefined>();
    // Answers at the press, before the next render: two presses send one write.
    const isOut = useRef(false);
    const isMounted = useRef(true);
    const summary = typed ?? (stored !== undefined && isBehind(rows, stored) ? stored.text : draft?.body ?? "");

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    // Leaving with the box still in focus gives it no blur: the summary is saved on the way out. A write still out saves it or is the
    // submit that takes it along. Sign-out has emptied `unsavedText` by then, so nothing is written for an account that is gone.
    const leave = useRef<() => void>(() => undefined);

    useEffect(() => {
        leave.current = () => {
            const text = unsavedText.get(summaryBox);

            if (text === undefined || headSha === undefined || isOut.current || control.disabled) {
                return;
            }

            settleQuietly(async () => {
                const { status } = await saveReview(getClient(), address, { body: text, commitId: headSha });

                if (status === "ok") {
                    unsavedText.forget(summaryBox, text);
                }
            });
        };
    });

    useEffect(() => () => leave.current(), []);

    const tell = (message: string): void => {
        setNotice(message);
        AccessibilityInfo.announceForAccessibility(message);
    };

    /** Runs one write while no other is out. The writes answer with outcomes and never throw. */
    const alone = async (kind: "edit" | "submit", write: () => Promise<void>): Promise<void> => {
        if (isOut.current) {
            return;
        }

        isOut.current = true;
        setOut(kind);
        await write();
        isOut.current = false;
        setOut(undefined);
    };

    const wasStored = ({ status }: DraftEdit): boolean => {
        if (status === "ok") {
            setNotice(undefined);
        } else {
            tell(reviewText().edits[status]);
        }

        return status === "ok";
    };

    const store = async (snapshot: PullRequestSnapshot, verdict?: ReviewVerdict): Promise<boolean> => {
        const edit = await saveReview(getClient(), address, { body: summary, commitId: snapshot.info.headSha, ...verdict !== undefined && { verdict } });
        const isStored = wasStored(edit);

        if (isStored) {
            setStored({ draftId: draft?.id, over: rows, revision: edit.revision ?? 0, text: summary });
            unsavedText.forget(summaryBox, summary);
            // Text typed while this was out stays, and is stored by its own save.
            setTyped((current) => {
                if (current === summary) {
                    return undefined;
                }

                return current;
            });
        }

        return isStored;
    };

    /** Saves a comment. After a save with no answer the draft is read first, so a new comment that went through is not added twice. */
    const sendComment = async ({ body, place, sentBody }: Composer): Promise<DraftEdit> => {
        if (sentBody === undefined || place.commentId !== undefined) {
            return await saveComment(getClient(), address, place, body);
        }

        return await withCatch(
            async (): Promise<DraftEdit> => {
                const saved = savedComment(await readDraft(getClient(), address), place, sentBody);

                if (saved?.body === body) {
                    return { status: "ok" };
                }

                return await saveComment(getClient(), address, { ...place, ...saved !== undefined && { commentId: saved.id } }, body);
            },
            () => {
                return { status: "unconfirmed" };
            },
        );
    };

    return {
        closeComposer: () => setComposer(undefined),
        composer,
        discard: async (confirmed) =>
            await alone("edit", async () => {
                if (userId === undefined || !wasStored(await discardReview(getClient(), address, confirmed, userId))) {
                    return;
                }

                unsavedText.set(summaryBox, undefined);
                setTyped(undefined);
                setStored(undefined);
                tell(reviewText().discarded);
            }),
        discardComposer: () => {
            if (composer === undefined) {
                return;
            }

            unsavedText.set(commentBox(composer.place), undefined);
            setComposer(undefined);
        },
        draft,
        hasLoadError: loadError !== undefined,
        isBusy: out !== undefined,
        isSubmitting: out === "submit",
        notice,
        openComposer: (place, body) => {
            const box = commentBox(place);
            const kept = unsavedText.get(box);

            // Text kept from a save that got no answer may be a comment by now: it is not offered to be written again.
            if (kept !== undefined && savedComment(draft, place, kept) !== undefined) {
                unsavedText.forget(box, kept);
            }

            const text = unsavedText.get(box);

            // A save of it may still be out, from before the screen was left: the next save looks in the draft first.
            setComposer({ body: text ?? body, error: undefined, place, ...text !== undefined && { sentBody: text } });
        },
        remove: async (commentId) =>
            await alone("edit", async () => {
                wasStored(await deleteComment(getClient(), address, commentId));
            }),
        saveComposer: async () =>
            await alone("edit", async () => {
                if (composer === undefined) {
                    return;
                }

                const { status } = await sendComment(composer);
                const isSaved = status === "ok";
                const message = isSaved ? reviewText().commentSaved : reviewText().edits[status];

                if (isSaved) {
                    unsavedText.forget(commentBox(composer.place), composer.body);
                }

                // Only the box this save was pressed in: it may be closed by now, or another line's may be open.
                setComposer((current) => {
                    if (current?.place !== composer.place) {
                        return current;
                    }

                    return isSaved ? undefined : { ...current, error: message, ...status === "unconfirmed" && { sentBody: composer.body } };
                });
                AccessibilityInfo.announceForAccessibility(message);
            }),
        saveSummary: async (snapshot) =>
            await alone("edit", async () => {
                if (typed !== undefined) {
                    await store(snapshot);
                }
            }),
        setSummary: (text) => {
            unsavedText.set(summaryBox, text);
            setTyped(text);
        },
        setVerdict: async (snapshot, verdict) =>
            await alone("edit", async () => {
                await store(snapshot, verdict);
            }),
        submit: async (snapshot) =>
            await alone("submit", async () => {
                // The review posts what is stored: text that could not be stored is not left out of it silently.
                if (userId === undefined || (typed !== undefined && !await store(snapshot)) || !isMounted.current) {
                    return;
                }

                const answer = await submitReview(getClient(), address, comparisonOf(snapshot.info), userId);

                // The screen is gone, or another account's: what came of it is not said there.
                if (!isMounted.current) {
                    return;
                }

                // Also when no answer came: the review may be posted, and its summary must not come back into the box.
                setStored(undefined);

                tell(submitWords(answer, host, reviewText(), pullRequestText()));
                onSubmitted();
            }),
        summary,
        typeComment: (body) => {
            if (composer === undefined) {
                return;
            }

            unsavedText.set(commentBox(composer.place), body);
            setComposer({ ...composer, body, error: undefined });
        },
    };
};
