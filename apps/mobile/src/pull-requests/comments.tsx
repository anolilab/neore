import type { ReviewThread } from "@neore/backend/source-control/types";
import { KeyboardAvoidingView, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import type { DraftComment, ReviewDraft } from "./review-api";
import { reviewText } from "./review-text";
import { BUTTON, ERROR_TEXT, HEADING, QUIET_BUTTON, SMALL } from "./styles";
import type { ReviewState } from "./use-review";

const CARD = { borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, gap: 8, marginHorizontal: 16, marginVertical: 4, padding: 12 } as const;

const placeWords = ({ line, path, side }: { line: number | null; path: string; side: "new" | "old" }): string => {
    if (line === null) {
        return path;
    }

    const text = reviewText();

    return fill(side === "old" ? text.placeOld : text.place, { line, path });
};

/** One conversation on the host, to read. Its comments are shown as plain text. */
export const ThreadCard = ({ thread }: { thread: ReviewThread }) => {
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

/** Writing a comment on one line. It goes to the review draft, not to the host; a save that fails keeps the text and says why. */
export const CommentComposer = ({ review }: { review: ReviewState }) => {
    const text = reviewText();
    const control = useWriteControl("composer");
    const { closeComposer, composer, discardComposer, isBusy, typeComment } = review;

    if (composer === undefined) {
        return null;
    }

    const { body, error, place } = composer;
    const isOff = control.disabled || isBusy || body.trim() === "";

    return (
        <Modal animationType="fade" onRequestClose={closeComposer} transparent visible>
            {/* The keyboard is open for as long as the box is: what it covers is taken off the height, and the rest scrolls. */}
            <KeyboardAvoidingView behavior="padding" style={{ backgroundColor: "rgba(0, 0, 0, 0.4)", flex: 1 }}>
                <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }} keyboardShouldPersistTaps="handled">
                <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, borderRadius: 12, gap: 12, padding: 16 }}>
                    <Text accessibilityRole="header" numberOfLines={3} style={{ ...HEADING, color: COLORS.ink }}>
                        {placeWords(place)}
                    </Text>
                    <TextInput
                        accessibilityLabel={text.commentLabel}
                        autoFocus
                        editable={!isBusy}
                        multiline
                        onChangeText={typeComment}
                        placeholder={text.commentLabel}
                        style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, color: COLORS.ink, maxHeight: 200, minHeight: 88, padding: 12 }}
                        value={body}
                    />
                    {error === undefined ? null : <Text accessibilityRole="alert" style={ERROR_TEXT}>{error}</Text>}
                    {control.reason === undefined ? null : <Text style={{ color: COLORS.ink }}>{control.reason}</Text>}
                    <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ busy: isBusy, disabled: isOff }}
                        disabled={isOff}
                        onPress={() => settleQuietly(review.saveComposer())}
                        style={{ ...BUTTON, opacity: isOff ? 0.5 : 1 }}
                    >
                        <Text style={{ color: COLORS.paper }}>{isBusy ? text.saving : text.save}</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={discardComposer} style={QUIET_BUTTON}>
                        <Text style={{ color: COLORS.ink }}>{text.cancel}</Text>
                    </Pressable>
                </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </Modal>
    );
};
