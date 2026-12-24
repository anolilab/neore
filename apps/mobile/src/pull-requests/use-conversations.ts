import { api } from "@neore/backend/api";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { PullRequestRef, ReviewThread } from "@neore/backend/source-control/types";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { getClient } from "@/lib/lunora";

import type { ThreadChanges } from "./conversation-rules";
import { NO_CHANGES, withChanges } from "./conversation-rules";
import { conversationText } from "./conversation-text";
import { unsavedText } from "./unsaved-text";
import type { HostPage, HostPages } from "./use-host-read";
import type { HostWrites } from "./use-host-writes";

/** The reply being typed. Held by the screen, so a refresh of the diff under it does not take the text away. */
interface Reply {
    body: string;
    /** Why the last try did not go through; the text stays. */
    error: string | undefined;
    thread: ReviewThread;
}

export interface Conversations {
    canReply: (thread: ReviewThread) => boolean;
    /** Whether the person may resolve this conversation, or reopen a resolved one. */
    canToggle: (thread: ReviewThread) => boolean;
    /** Closes the box; its text comes back when the conversation is answered again. */
    closeReply: () => void;
    /** Closes the box and drops its text. */
    discardReply: () => void;
    openReply: (thread: ReviewThread) => void;
    reply: Reply | undefined;
    sendReply: () => Promise<void>;
    threads: ReviewThread[];
    /** Resolves an open conversation, reopens a resolved one. */
    toggle: (thread: ReviewThread) => Promise<void>;
    typeReply: (body: string) => void;
}

type FirstPage = HostPage<ReviewThread, string> | undefined;

/** The review conversations of a pull request, with a reply and resolving. Both are written on the host at once, apart from the review. */
export const useConversations = ({
    address,
    capabilities,
    read,
    writes,
}: {
    address: PullRequestRef;
    capabilities: HostCapabilityReportInput | undefined;
    read: HostPages<ReviewThread, string>;
    writes: HostWrites;
}): Conversations => {
    const userId = useAuth().user?.id;
    const [reply, setReply] = useState<Reply | undefined>();
    // Kept with the read they were made over: a newer one has them itself.
    const [changed, setChanged] = useState<{ changes: ThreadChanges; over: FirstPage }>({ changes: NO_CHANGES, over: undefined });
    const latest = useRef<FirstPage>(undefined);
    const boxOf = (thread: ReviewThread): string => `${userId ?? ""}:${address.repository}#${String(address.number)}:reply:${thread.id}`;

    useEffect(() => {
        latest.current = read.data;
    }, [read.data]);

    const change = (make: (changes: ThreadChanges) => ThreadChanges): void =>
        setChanged((current) => {
            return { changes: make(current.over === latest.current ? current.changes : NO_CHANGES), over: latest.current };
        });

    return {
        canReply: (thread) => thread.comments.length > 0 && isHostCapabilityAvailable(capabilities, "review.replies"),
        canToggle: (thread) => (thread.isResolved ? thread.canUnresolve : thread.canResolve) && isHostCapabilityAvailable(capabilities, "review.resolveThreads"),
        closeReply: () => setReply(undefined),
        discardReply: () => {
            if (reply === undefined) {
                return;
            }

            unsavedText.set(boxOf(reply.thread), undefined);
            setReply(undefined);
        },
        openReply: (thread) => setReply({ body: unsavedText.get(boxOf(thread)) ?? "", error: undefined, thread }),
        reply,
        sendReply: async () => {
            const [first] = reply?.thread.comments ?? [];

            if (reply === undefined || first === undefined) {
                return;
            }

            const { body, thread } = reply;
            const outcome = await writes.send(
                thread.id,
                async (signal) =>
                    await getClient().action(api.source_control.review_functions.replyToReviewThread, { ...address, body, commentId: first.id }, { signal }),
            );

            if (outcome === undefined) {
                return;
            }

            // Only the box this was sent from: it may be closed by now, or another conversation's may be open.
            setReply((current) => {
                if (current?.thread.id !== thread.id) {
                    return current;
                }

                return outcome.words === undefined ? undefined : { ...current, error: outcome.words };
            });

            if (outcome.answer !== undefined) {
                const { commentId } = outcome.answer;
                const text = conversationText();

                unsavedText.forget(boxOf(thread), body);
                change(({ replies, resolved }) => {
                    const comment = { authorLogin: text.you, body, createdAt: Date.now(), id: commentId };

                    return { replies: { ...replies, [thread.id]: [...replies[thread.id] ?? [], comment] }, resolved };
                });
                AccessibilityInfo.announceForAccessibility(text.replySent);
            }
        },
        threads: withChanges(read.items, changed.over === read.data ? changed.changes : NO_CHANGES),
        toggle: async (thread) => {
            const isResolved = !thread.isResolved;
            const outcome = await writes.send(
                thread.id,
                async (signal) =>
                    await getClient().action(api.source_control.review_functions.setReviewThreadResolved, { resolved: isResolved, threadId: thread.id }, { signal }),
            );

            if (outcome?.answer !== undefined) {
                change(({ replies, resolved }) => {
                    return { replies, resolved: { ...resolved, [thread.id]: isResolved } };
                });
                AccessibilityInfo.announceForAccessibility(isResolved ? conversationText().resolvedNow : conversationText().reopenedNow);
            }
        },
        typeReply: (body) => {
            if (reply === undefined) {
                return;
            }

            unsavedText.set(boxOf(reply.thread), body);
            setReply({ ...reply, body, error: undefined });
        },
    };
};
