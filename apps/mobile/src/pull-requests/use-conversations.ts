import { api } from "@neore/backend/api";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { PullRequestRef, ReviewThread } from "@neore/backend/source-control/types";
import { useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { getClient } from "@/lib/lunora";

import type { ThreadChange } from "./conversation-rules";
import { notYetRead, withChanges } from "./conversation-rules";
import { conversationText } from "./conversation-text";
import { unsavedText } from "./unsaved-text";
import type { HostPages } from "./use-host-read";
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

/** The review conversations of a pull request, with a reply and resolving. Both are written on the host at once, apart from the review. */
export const useConversations = ({
    address,
    capabilities,
    host,
    read,
    writes,
}: {
    address: PullRequestRef;
    capabilities: HostCapabilityReportInput | undefined;
    host: string;
    read: HostPages<ReviewThread, string>;
    writes: HostWrites;
}): Conversations => {
    const userId = useAuth().user?.id;
    const [reply, setReply] = useState<Reply | undefined>();
    const [changes, setChanges] = useState<ReadonlyArray<ThreadChange>>([]);
    const boxOf = (thread: ReviewThread): string => `${userId ?? ""}:${address.repository}#${String(address.number)}:reply:${thread.id}`;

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
        openReply: (thread) => {
            const box = boxOf(thread);

            setReply({ body: unsavedText.get(box) ?? "", error: unsavedText.warningOf(box), thread });
        },
        reply,
        sendReply: async () => {
            const [first] = reply?.thread.comments ?? [];

            if (reply === undefined || first === undefined) {
                return;
            }

            const { body, thread } = reply;
            const box = boxOf(thread);
            const text = conversationText();

            // Until the host answers it may have the reply: someone who leaves and comes back to the text is told so.
            unsavedText.warn(box, body, fill(text.unconfirmed, { host }));

            const outcome = await writes.send(
                thread.id,
                text.replySent,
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

            if (outcome.answer === undefined) {
                unsavedText.warn(box, body, outcome.words);

                return;
            }

            const at = Date.now();
            const sent = { authorLogin: text.you, body, createdAt: at, id: outcome.answer.commentId };

            unsavedText.forget(box, body);
            setChanges((current) => [...current, { at, reply: sent, threadId: thread.id }]);
        },
        threads: withChanges(read.items, notYetRead(changes, read.readAt)),
        toggle: async (thread) => {
            const isResolved = !thread.isResolved;
            const outcome = await writes.send(
                thread.id,
                isResolved ? conversationText().resolvedNow : conversationText().reopenedNow,
                async (signal) =>
                    await getClient().action(api.source_control.review_functions.setReviewThreadResolved, { resolved: isResolved, threadId: thread.id }, { signal }),
            );

            if (outcome?.answer !== undefined) {
                const at = Date.now();

                setChanges((current) => [...current, { at, isResolved, threadId: thread.id }]);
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
