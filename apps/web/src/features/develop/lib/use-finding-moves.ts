import { useLingui } from "@lingui/react/macro";
import { useRef, useState } from "react";

import { useDismissWords } from "../components/finding-dismiss";
import type { DismissReason, Row } from "./findings";
import { topCommentOf } from "./findings";
import type { ThreadOutcome, useFindings } from "./use-findings";
import { useReviewMessages } from "./use-review-messages";

/** What a row says when something it was asked to do did not work. */
export interface FailureView {
    /** The reply was posted but the thread stays open: the row says so in one block, with the one button that closes it. */
    notClosed?: true;
    text: string;
}

/** A dismissal that can be taken back right after it. */
export interface UndoLine {
    id: string;
    key: string;
    kind: "finding" | "thread";
    title: string;
}

export const undoLineOf = (row: Row): UndoLine => {
    return { id: row.id, key: row.key, kind: row.kind === "finding" ? "finding" : "thread", title: row.title };
};

type Found = ReturnType<typeof useFindings>;

const NONE_BUSY: ReadonlySet<string> = new Set();

/** What a row shows about adding it to the review: a refusal is said as it is; an answer of yes only while the review draft still holds it. */
export interface Notice {
    kind: "added" | "refused";
    text: string;
}

/**
 * What the person does to a finding or a thread on the findings page, and what comes of it: dismissing, closing a thread whose reason is
 * posted, opening one again, adding a finding to the review, with what is under way, what failed and what can be undone.
 */
export const useFindingMoves = ({
    found,
    headSha,
    hostLabel,
    onFormDone,
    onReopened,
    requestNoun,
}: {
    found: Pick<Found, "addToReview" | "dismissFinding" | "dismissThread" | "reopenFinding" | "store" | "undoThread">;
    headSha: string;
    hostLabel: string;
    /** The dismissal form of that row has nothing left to ask: it was dismissed, or its reason is posted. */
    onFormDone: (key: string) => void;
    /** A row is open again: it goes back to the open shelf, where focus can follow it. */
    onReopened: (key: string) => void;
    requestNoun: string;
}) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const dismissWords = useDismissWords();
    // Each row is under way on its own: the end of one says nothing of another.
    const running = useRef(new Set<string>());
    const [busy, setBusy] = useState<ReadonlySet<string>>(NONE_BUSY);
    const [failures, setFailures] = useState<Readonly<Record<string, FailureView>>>({});
    const [notices, setNotices] = useState<Readonly<Record<string, Notice>>>({});
    const [undo, setUndo] = useState<{ line: UndoLine; note: string | null; token: number } | null>(null);
    // The reason of a reply that was posted: closing the thread needs it before the store has said so.
    const posted = useRef(new Map<string, { note: string; reason: DismissReason }>());

    const setFailure = (key: string, failure: FailureView | null) =>
        setFailures((known) => (failure === null ? Object.fromEntries(Object.entries(known).filter(([name]) => name !== key)) : { ...known, [key]: failure }));

    /** Runs one thing on a row, and not a second while that is under way. */
    const withRow = async (key: string, run: () => Promise<void>): Promise<void> => {
        if (running.current.has(key)) {
            return;
        }

        running.current.add(key);
        setBusy(new Set(running.current));

        await run();

        running.current.delete(key);
        setBusy(new Set(running.current));
    };

    const gone = (status: string): string => {
        if (status === "submitting") {
            return t`Your review is being submitted with this in it. Try again when it is done.`;
        }

        return status === "not_found" ? t`That finding is gone.` : t`Could not save this. Try again.`;
    };

    const threadFailure = (outcome: Extract<ThreadOutcome, { kind: "failed" }>): FailureView => {
        const detail = messages.write({ reason: outcome.reason, status: outcome.status });

        if (outcome.stage === "resolve") {
            return { notClosed: true, text: detail };
        }

        if (outcome.stage === "reply") {
            switch (outcome.status) {
                case "busy": {
                    return { text: t`Your reason is being posted already. Wait a moment, then look again.` };
                }
                case "unclear": {
                    return { text: t`The thread does not tell whether your reason was posted. Look at it on ${hostLabel}, and reply or close it there.` };
                }
                // An answer that never came says nothing about whether the reply went out.
                case "unconfirmed": {
                    return { text: t`${hostLabel} did not answer, so your reason may be posted. Dismiss it again to find out: it is not posted twice.` };
                }
                default: {
                    return { text: `${t`Nothing was posted.`} ${detail}` };
                }
            }
        }

        return { text: t`Could not tell whether this worked. Check the thread on ${hostLabel}.` };
    };

    const dismissFinding = async (row: Row, reason: DismissReason, note: string): Promise<boolean> => {
        const status = await found.dismissFinding(row.id, reason, note);

        if (status !== "dismissed") {
            setFailure(row.key, { text: gone(status) });
        }

        return status === "dismissed";
    };

    const dismissThread = async (row: Row, commentId: string, reason: DismissReason, note: string): Promise<boolean> => {
        posted.current.set(row.key, { note, reason });

        const outcome = await found.dismissThread({ body: dismissWords.replyFor(reason, note), commentId, note, reason, threadId: row.id });

        if (outcome.kind === "ok") {
            return true;
        }

        setFailure(row.key, threadFailure(outcome));

        // The reply is out: the form has nothing left to ask, and the row's one block offers to close the thread.
        if (outcome.stage === "resolve") {
            onFormDone(row.key);
        }

        return false;
    };

    const dismiss = async (row: Row, reason: DismissReason, note: string): Promise<void> => {
        const top = topCommentOf(row);

        await withRow(row.key, async () => {
            setFailure(row.key, null);

            let done = false;

            if (row.kind === "finding") {
                done = await dismissFinding(row, reason, note);
            } else if (top !== undefined) {
                done = await dismissThread(row, top.id, reason, note);
            }

            if (done) {
                onFormDone(row.key);
                setUndo((known) => {
                    return { line: undoLineOf(row), note: null, token: (known?.token ?? 0) + 1 };
                });
            }
        });
    };

    // A reason that was posted while the thread stayed open: closing it again only closes it.
    const close = async (row: Row): Promise<void> => {
        const reasoned = found.store?.threads.find((entry) => entry.threadId === row.id) ?? posted.current.get(row.key);
        const top = topCommentOf(row);

        if (reasoned === undefined || top === undefined) {
            return;
        }

        await withRow(row.key, async () => {
            setFailure(row.key, null);

            const outcome = await found.dismissThread({
                body: dismissWords.replyFor(reasoned.reason, reasoned.note),
                commentId: top.id,
                note: reasoned.note,
                reason: reasoned.reason,
                threadId: row.id,
            });

            if (outcome.kind === "failed") {
                setFailure(row.key, threadFailure(outcome));
            }
        });
    };

    const reopen = async (line: UndoLine, from: "shelf" | "undo"): Promise<void> => {
        setFailure(line.key, null);

        if (line.kind === "finding") {
            const status = await found.reopenFinding(line.id);

            if (status !== "open") {
                setFailure(line.key, { text: gone(status) });

                return;
            }

            setUndo((known) => (known !== null && from === "undo" ? null : known));
            onReopened(line.key);

            return;
        }

        const outcome = await found.undoThread(line.id);

        if (outcome.kind === "failed") {
            setFailure(line.key, { text: messages.write({ reason: outcome.reason, status: outcome.status }) });

            return;
        }

        setUndo((known) =>
            known !== null && from === "undo" ? { ...known, note: t`The thread is open again. The reply you posted stays on ${hostLabel}.` } : known,
        );
        onReopened(line.key);
    };

    const addToReview = async (row: Row): Promise<void> => {
        const status = await found.addToReview(row.id, headSha);
        const refusals: Record<string, string> = {
            head_moved: t`The ${requestNoun} has a newer commit. Read it again in the guide before adding this.`,
            not_found: t`That finding is gone.`,
            not_ready: t`This cannot be added any more.`,
            submitting: t`Your review is being submitted. Try again when it is done.`,
            too_many: t`Your review already holds as many comments as ${hostLabel} takes in one review.`,
        };
        const notice: Notice =
            status === "applied"
                ? { kind: "added", text: t`Added to your review. Nothing is posted until you submit the review.` }
                : { kind: "refused", text: refusals[status] ?? t`That did not work. Try again.` };

        setNotices((known) => {
            return { ...known, [row.key]: notice };
        });
    };

    return { addToReview, busy, close, dismiss, failures, notices, reopen, undo, undoToken: undo !== null && undo.note === null ? undo.token : 0 };
};
