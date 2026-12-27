import type { DiffComment } from "@neore/client-runtime";
import { MAX_COMMENT_CHARS, MAX_DRAFT_COMMENTS } from "@neore/client-runtime";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { reviewText } from "../../pull-requests/review-text";
import { TextDialog } from "../../pull-requests/text-dialog";
import { fill } from "../collections/text";
import { useChangesColors } from "./colors";
import { diffCommentsText } from "./comments-text";
import type { DiffComments } from "./diff-comments-store";
import { useChatComments } from "./diff-comments-store";
import { placeWords } from "./place-words";

export const QuietButton = ({ accessibilityLabel, isOff = false, label, onPress }: { accessibilityLabel?: string; isOff?: boolean; label: string; onPress: () => void }) => {
    const colors = useChangesColors();

    return (
        <Pressable
            accessibilityLabel={accessibilityLabel}
            accessibilityRole="button"
            accessibilityState={{ disabled: isOff }}
            disabled={isOff}
            onPress={onPress}
            style={{
                alignItems: "center",
                borderColor: colors.edge,
                borderRadius: 8,
                borderWidth: 1,
                justifyContent: "center",
                minHeight: 44,
                minWidth: 44,
                opacity: isOff ? 0.5 : 1,
                paddingHorizontal: 12,
            }}
        >
            <Text style={{ color: colors.text }}>{label}</Text>
        </Pressable>
    );
};

/** A drafted comment. What it says is the person's own plain text. */
export const CommentCard = ({ chat, comment, comments }: { chat: string; comment: DiffComment; comments: DiffComments }) => {
    const text = reviewText();
    const colors = useChangesColors();
    const place = placeWords(comment);

    return (
        <View style={{ backgroundColor: colors.surface, borderColor: colors.edge, borderRadius: 8, borderWidth: 1, gap: 8, margin: 8, padding: 12 }}>
            <Text style={{ color: colors.muted, fontSize: 12 }}>{place}</Text>
            <Text style={{ color: colors.text }}>{comment.text}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <QuietButton accessibilityLabel={`${text.edit}: ${place}`} label={text.edit} onPress={() => comments.start(chat, comment, comment)} />
                <QuietButton accessibilityLabel={`${text.remove}: ${place}`} label={text.remove} onPress={() => comments.remove(chat, comment.id)} />
            </View>
        </View>
    );
};

/** A comment whose box was closed with words in it. */
export const UnfinishedComment = ({ chat, comments }: { chat: string; comments: DiffComments }) => {
    const text = diffCommentsText();
    const colors = useChangesColors();
    const { box } = useChatComments(comments, chat);

    if (box === undefined || box.isOpen) {
        return null;
    }

    return (
        <View style={{ alignItems: "flex-start", gap: 8, padding: 12 }}>
            <Text style={{ color: colors.text }}>{fill(text.unfinished, { place: placeWords(box.place) })}</Text>
            <QuietButton label={text.goOn} onPress={() => comments.reopen(chat)} />
        </View>
    );
};

/** The box a comment is written in, over the screen that shows it. */
export const CommentDialog = ({ chat, comments }: { chat: string; comments: DiffComments }) => {
    const text = diffCommentsText();
    const { box } = useChatComments(comments, chat);
    const [isFull, setIsFull] = useState(false);

    if (box?.isOpen !== true) {
        return null;
    }

    return (
        <TextDialog
            body={box.text}
            cancelLabel={reviewText().cancel}
            error={isFull ? fill(text.full, { count: MAX_DRAFT_COMMENTS }) : undefined}
            isBusy={false}
            label={reviewText().commentLabel}
            maxLength={MAX_COMMENT_CHARS}
            note={box.isRefused ? text.finishFirst : undefined}
            onCancel={() => {
                setIsFull(false);
                comments.cancel(chat);
            }}
            onChange={(body) => comments.type(chat, body)}
            onClose={() => comments.close(chat)}
            onSave={() => setIsFull(!comments.save(chat))}
            saveLabel={text.addComment}
            savingLabel={text.addComment}
            title={placeWords(box.place)}
        />
    );
};
