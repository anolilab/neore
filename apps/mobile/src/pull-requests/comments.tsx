import type { ReviewThread } from "@neore/backend/source-control/types";
import { Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { conversationText } from "./conversation-text";
import type { DraftComment, ReviewDraft } from "./review-api";
import { reviewText } from "./review-text";
import { ERROR_TEXT, QUIET_BUTTON, SMALL } from "./styles";
import { TextDialog } from "./text-dialog";
import type { Conversations } from "./use-conversations";
import type { HostWrites } from "./use-host-writes";
import type { ReviewState } from "./use-review";

const CARD = { borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, gap: 8, marginHorizontal: 16, marginVertical: 4, padding: 12 } as const;

const placeWords = ({ line, path, side }: { line: number | null; path: string; side: "new" | "old" }): string => {
    if (line === null) {
        return path;
    }

    const text = reviewText();

    return fill(side === "old" ? text.placeOld : text.place, { line, path });
};

/** Answers a conversation, and resolves or reopens it, where the host lets this account. */
const ThreadActions = ({ conversations, thread, writes }: { conversations: Conversations; thread: ReviewThread; writes: HostWrites }) => {
    const text = conversationText();
    const control = useWriteControl("manage");
    const { busyId, notice } = writes;
    const isOff = control.disabled || busyId !== undefined;
    const style = { ...QUIET_BUTTON, opacity: isOff ? 0.5 : 1 };

    return (
        <>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {conversations.canReply(thread)
                    ? (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isOff }}
                            disabled={isOff}
                            onPress={() => conversations.openReply(thread)}
                            style={style}
                        >
                            <Text>{text.reply}</Text>
                        </Pressable>
                    )
                    : null}
                {conversations.canToggle(thread)
                    ? (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ busy: busyId === thread.id, disabled: isOff }}
                            disabled={isOff}
                            onPress={() => settleQuietly(conversations.toggle(thread))}
                            style={style}
                        >
                            <Text>{thread.isResolved ? text.reopen : text.resolve}</Text>
                        </Pressable>
                    )
                    : null}
            </View>
            {notice?.id === thread.id ? <Text accessibilityRole="alert" style={ERROR_TEXT}>{notice.words}</Text> : null}
        </>
    );
};

/** One conversation on the host. Its comments are shown as plain text. */
export const ThreadCard = ({ conversations, thread, writes }: { conversations: Conversations; thread: ReviewThread; writes: HostWrites }) => {
    const text = reviewText();
    const isCut = thread.commentsComplete === false || (thread.commentCount ?? 0) > thread.comments.length;

    return (
        <View style={CARD}>
            <Text style={SMALL}>
                {[placeWords(thread), ...thread.isResolved ? [text.resolved] : [], ...thread.isOutdated ? [text.outdated] : []].join(" · ")}
            </Text>
            {thread.comments.map((comment) => (
                <View accessible key={comment.id} style={{ gap: 2 }}>
                    <Text style={{ ...SMALL, fontWeight: "600" }}>{`${comment.authorLogin} · ${new Date(comment.createdAt).toLocaleString()}`}</Text>
                    <Text>{comment.body}</Text>
                </View>
            ))}
            {isCut ? <Text style={SMALL}>{text.threadCut}</Text> : null}
            <ThreadActions conversations={conversations} thread={thread} writes={writes} />
        </View>
    );
};

/** A comment of the person's own review, not submitted yet: it can still be changed or deleted. */
export const DraftCard = ({ comment, draft, review }: { comment: DraftComment; draft: ReviewDraft; review: ReviewState }) => {
    const text = reviewText();
    const control = useWriteControl("manage");
    const isOff = control.disabled || review.isBusy || draft.submitting;
    const { line, path, side, startLine } = comment;
    // An edit stays on the commit the comment was written on, which its line number counts.
    const place = { commentId: comment.id, commitId: draft.commitId, line, path, side, startLine };

    return (
        <View style={{ ...CARD, borderColor: COLORS.ink }}>
            <Text style={SMALL}>{`${text.pending} · ${placeWords(comment)}`}</Text>
            <Text>{comment.body}</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isOff }}
                    disabled={isOff}
                    onPress={() => review.openComposer(place, comment.body)}
                    style={{ ...QUIET_BUTTON, opacity: isOff ? 0.5 : 1 }}
                >
                    <Text>{text.edit}</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isOff }}
                    disabled={isOff}
                    onPress={() => settleQuietly(review.remove(comment.id))}
                    style={{ ...QUIET_BUTTON, opacity: isOff ? 0.5 : 1 }}
                >
                    <Text>{text.remove}</Text>
                </Pressable>
            </View>
        </View>
    );
};

/** Writing a comment on one line. It goes to the review draft, not to the host. */
export const CommentComposer = ({ review }: { review: ReviewState }) => {
    const text = reviewText();
    const { closeComposer, composer, discardComposer, isBusy, saveComposer, typeComment } = review;

    if (composer === undefined) {
        return null;
    }

    return (
        <TextDialog
            body={composer.body}
            cancelLabel={text.cancel}
            error={composer.error}
            isBusy={isBusy}
            label={text.commentLabel}
            onCancel={discardComposer}
            onChange={typeComment}
            onClose={closeComposer}
            onSave={() => settleQuietly(saveComposer())}
            saveLabel={text.save}
            savingLabel={text.saving}
            title={placeWords(composer.place)}
        />
    );
};

/** Answering a conversation. The reply is on the host as soon as it is sent. */
export const ReplyComposer = ({ conversations, host, isBusy }: { conversations: Conversations; host: string; isBusy: boolean }) => {
    const text = conversationText();
    const { closeReply, discardReply, reply, sendReply, typeReply } = conversations;

    if (reply === undefined) {
        return null;
    }

    return (
        <TextDialog
            body={reply.body}
            cancelLabel={text.cancel}
            error={reply.error}
            isBusy={isBusy}
            label={text.replyLabel}
            note={fill(text.replyNote, { host })}
            onCancel={discardReply}
            onChange={typeReply}
            onClose={closeReply}
            onSave={() => settleQuietly(sendReply())}
            saveLabel={text.send}
            savingLabel={text.sending}
            title={placeWords(reply.thread)}
        />
    );
};
