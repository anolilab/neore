import type { DiffFileLine, DiffLineRange } from "@neore/client-runtime";
import { describeRange } from "@neore/client-runtime";
import { useEffect } from "react";
import { AccessibilityInfo, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { reviewText } from "../../pull-requests/review-text";
import { fill } from "../collections/text";
import { useChangesColors } from "./colors";
import { QuietButton, UnfinishedComment } from "./comment-parts";
import { diffCommentsText } from "./comments-text";
import type { DiffComments } from "./diff-comments-store";
import { useChatComments } from "./diff-comments-store";
import type { LineSelection } from "./selection";
import { selectedRange, stepSelection } from "./selection";

const rangeWords = (range: DiffLineRange): string => {
    const text = diffCommentsText();
    const numbers = describeRange(range, text.removed);

    return range.from === range.to ? fill(reviewText().line, { line: numbers }) : fill(text.lines, { lines: numbers });
};

/** What to do with the chosen lines. A line of code is less than 44 pt high, so the choice can be moved here with controls that are not. */
const SelectionBar = ({ isOff, lines, onChange, onComment, reason, selection }: {
    isOff: boolean;
    lines: ReadonlyArray<DiffFileLine>;
    onChange: (selection: LineSelection | undefined) => void;
    onComment: (range: DiffLineRange) => void;
    reason: string | undefined;
    selection: LineSelection;
}) => {
    const text = diffCommentsText();
    const colors = useChangesColors();
    const range = selectedRange(lines, selection);
    const words = range === undefined ? "" : rangeWords(range);
    const above = stepSelection(lines, selection, -1);
    const below = stepSelection(lines, selection, 1);

    // iOS has no live regions: a line chosen far from here is said.
    useEffect(() => {
        AccessibilityInfo.announceForAccessibility(words);
    }, [words]);

    if (range === undefined) {
        return null;
    }

    return (
        <View style={{ gap: 8, padding: 12 }}>
            <Text style={{ color: colors.text, fontWeight: "600" }}>{words}</Text>
            <Text style={{ color: colors.muted, fontSize: 12 }}>{reason ?? text.tapMore}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <QuietButton accessibilityLabel={text.lineAbove} isOff={above === undefined} label="↑" onPress={() => onChange(above)} />
                <QuietButton accessibilityLabel={text.lineBelow} isOff={below === undefined} label="↓" onPress={() => onChange(below)} />
                <QuietButton isOff={isOff} label={reviewText().comment} onPress={() => onComment(range)} />
                <QuietButton label={reviewText().cancel} onPress={() => onChange(undefined)} />
            </View>
        </View>
    );
};

/** Under the diff: the chosen lines, or else what is drafted in this chat and the way back to send it. */
export const DiffFooter = ({ chat, comments, isOff, lines, onChange, onComment, onLeave, reason, selection }: {
    chat: string;
    comments: DiffComments;
    isOff: boolean;
    lines: ReadonlyArray<DiffFileLine>;
    onChange: (selection: LineSelection | undefined) => void;
    onComment: (range: DiffLineRange) => void;
    onLeave: () => void;
    reason: string | undefined;
    selection: LineSelection | undefined;
}) => {
    const text = diffCommentsText();
    const colors = useChangesColors();
    const insets = useSafeAreaInsets();
    const { box, comments: drafted } = useChatComments(comments, chat);

    if (selection === undefined && drafted.length === 0 && (box === undefined || box.isOpen)) {
        return null;
    }

    return (
        // Half the screen at most, so the largest text leaves lines to choose from.
        <ScrollView contentContainerStyle={{ paddingBottom: insets.bottom }} style={{ backgroundColor: colors.surface, borderColor: colors.border, borderTopWidth: 1, flexGrow: 0, maxHeight: "50%" }}>
            {selection === undefined
                ? (
                    <>
                        {drafted.length > 0 && (
                            <View style={{ alignItems: "flex-start", gap: 8, padding: 12 }}>
                                <Text style={{ color: colors.text, fontWeight: "600" }}>{fill(text.commentsReady, { count: drafted.length })}</Text>
                                <QuietButton label={text.toChat} onPress={onLeave} />
                            </View>
                        )}
                        <UnfinishedComment chat={chat} comments={comments} />
                    </>
                )
                : <SelectionBar isOff={isOff} lines={lines} onChange={onChange} onComment={onComment} reason={reason} selection={selection} />}
        </ScrollView>
    );
};
