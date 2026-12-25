import { writtenNote } from "@neore/backend/acp/question-answers";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import { Text, View } from "react-native";

import { COLORS } from "../../lib/colors";
import type { HostQuestionText } from "./text";
import { hostQuestionText } from "./text";

const outcomeOf = (text: HostQuestionText, state: SavedHostQuestion["state"]): string => {
    switch (state) {
        case "answered": {
            return text.outcomeAnswered;
        }
        case "declined": {
            return text.outcomeDeclined;
        }
        case "expired": {
            return text.outcomeExpired;
        }
        case "refused": {
            return text.outcomeRefused;
        }
        case "unrecorded": {
            return text.outcomeUnrecorded;
        }
        default: {
            return text.outcomeCancelled;
        }
    }
};

/** A yes or no and a number are stored as values, never as text in one language: they are worded here. No grouping: a number may be a port or a year. */
const wordsOf = (text: HostQuestionText, value: boolean | number, locale: string | undefined): string => {
    if (typeof value === "number") {
        return new Intl.NumberFormat(locale, { maximumSignificantDigits: 21, useGrouping: false }).format(value);
    }

    return value ? text.yes : text.no;
};

/**
 * The questions a coding agent asked during a turn, read-only under its reply: what it asked and how each ended, with the answers beneath.
 * Plain text only.
 */
export const HostQuestionsRecord = ({ locale, questions }: { locale?: string; questions: ReadonlyArray<SavedHostQuestion> }) => {
    const text = hostQuestionText(locale);

    return (
        <View accessibilityLabel={text.recordLabel} accessibilityRole="list" style={{ gap: 8, marginTop: 8 }}>
            {questions.map((question) => (
                <View key={question.requestId} style={{ borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, gap: 4, padding: 8 }}>
                    <Text style={{ fontSize: 12, opacity: 0.7 }}>{outcomeOf(text, question.state)}</Text>
                    <Text selectable>{question.message}</Text>
                    {(question.answers ?? []).map((answer, index) => {
                        const note = writtenNote(answer, locale);
                        const shown = answer.value === undefined ? [...answer.selected, ...note === undefined ? [] : [note]] : [wordsOf(text, answer.value, locale)];

                        return (
                            // eslint-disable-next-line react-x/no-array-index-key -- two identical answers have no other identity
                            <Text key={`${index}:${answer.question}:${answer.note ?? answer.selected.join(",")}`} selectable>
                                {`${answer.question}: ${shown.join(", ")}`}
                            </Text>
                        );
                    })}
                </View>
            ))}
        </View>
    );
};
