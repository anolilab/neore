import type { AnswerProblemCode, HostQuestionField } from "@neore/backend/acp/question-answers";
import type { FieldDraft } from "@neore/backend/acp/question-draft";
import { QUESTION_TEXT_ANSWER_MAX } from "@neore/backend/acp/question-limits";
import type { ComponentRef } from "react";
import { useEffect, useRef } from "react";
import type { KeyboardTypeOptions } from "react-native";
import { AccessibilityInfo, findNodeHandle, Pressable, Text, TextInput, useColorScheme, View } from "react-native";

import { fill } from "../collections/text";
import type { LiveHostQuestion } from "./api";
import { HostQuestionCountdown } from "./host-question-countdown";
import type { HostQuestionText } from "./text";
import type { CardState } from "./use-host-questions";
import { EMPTY_FIELD } from "./use-host-questions";

const MIN_TARGET = 44;

const DARK = { border: "#555", error: "#ff8a80", muted: "#a6a8ad", primary: "#f4f4f2", primaryText: "#0e0f11", surface: "#1a1c20", text: "#f4f4f2" };
const LIGHT = { border: "#767676", error: "#b00020", muted: "#5c5d61", primary: "#0e0f11", primaryText: "#fff", surface: "#fff", text: "#0e0f11" };

type Colors = typeof LIGHT;

const problemWords = (text: HostQuestionText, code: AnswerProblemCode, field: HostQuestionField): string => {
    switch (code) {
        case "not_a_number": {
            return text.problemNotANumber;
        }
        case "not_a_whole_number": {
            return text.problemNotWhole;
        }
        case "out_of_range": {
            return text.problemOutOfRange;
        }
        case "pick_one": {
            return text.problemPickOne;
        }
        case "required": {
            return text.problemRequired;
        }
        case "too_long": {
            return text.problemTooLong;
        }
        case "wrong_format": {
            if (field.format === "email") {
                return text.problemEmail;
            }

            if (field.format === "uri") {
                return text.problemUri;
            }

            return field.format === "date" ? text.problemDate : text.problemDateTime;
        }
        case "wrong_length": {
            return text.problemWrongLength;
        }
        case "wrong_picks": {
            return text.problemWrongPicks;
        }
        default: {
            return text.problemGeneric;
        }
    }
};

/** The most UTF-16 units a text box takes: an agent's own `max` counts code points (an emoji is 2 units), so twice it is the most that can fit. */
const maxLengthOf = (field: HostQuestionField): number => Math.min(field.max === undefined ? QUESTION_TEXT_ANSWER_MAX : field.max * 2, QUESTION_TEXT_ANSWER_MAX);

/** The keyboard a field's text wants. A minus sign is on no iOS number pad, so a range that allows negatives gets the punctuation one. */
const keyboardOf = (field: HostQuestionField): KeyboardTypeOptions => {
    if (field.kind === "number" || field.kind === "integer") {
        if (field.min !== undefined && field.min >= 0) {
            return field.kind === "integer" ? "number-pad" : "decimal-pad";
        }

        return "numbers-and-punctuation";
    }

    if (field.format === "email") {
        return "email-address";
    }

    return field.format === "uri" ? "url" : "default";
};

/** What a typed form needs said, for the formats the phone has no picker for. */
const hintOf = (field: HostQuestionField, text: HostQuestionText): string | undefined => {
    if (field.format === "date") {
        return text.hintDate;
    }

    return field.format === "date-time" ? text.hintDateTime : undefined;
};

interface FieldViewProps {
    colors: Colors;
    disabled: boolean;
    draft: FieldDraft;
    // eslint-disable-next-line react/no-unused-prop-types -- read by the control the props are spread into
    error: string | undefined;
    field: HostQuestionField;
    onChange: (patch: Partial<FieldDraft>) => void;
    register: (id: string, node: ComponentRef<typeof View> | ComponentRef<typeof TextInput> | null) => void;
    text: HostQuestionText;
}

/** One option of a choice group: a radio or a checkbox, at least 44 points tall, the whole row pressable. */
const Option = ({ checked, colors, disabled, label, multi, onPress }: { checked: boolean; colors: Colors; disabled: boolean; label: string; multi: boolean; onPress: () => void }) => (
    <Pressable
        accessibilityRole={multi ? "checkbox" : "radio"}
        accessibilityState={{ checked, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={{ alignItems: "center", flexDirection: "row", gap: 10, minHeight: MIN_TARGET, opacity: disabled ? 0.5 : 1 }}
    >
        <View
            style={{
                alignItems: "center",
                borderColor: colors.text,
                borderRadius: multi ? 4 : 11,
                borderWidth: 2,
                height: 22,
                justifyContent: "center",
                width: 22,
            }}
        >
            {checked ? <View style={{ backgroundColor: colors.text, borderRadius: multi ? 1 : 6, height: 12, width: 12 }} /> : null}
        </View>
        <Text style={{ color: colors.text, flex: 1 }}>{label}</Text>
    </Pressable>
);

/** The picks a boolean field's draft stands for: Yes is the first option, No the second, nothing until it is answered. */
const pickedOf = (field: HostQuestionField, draft: FieldDraft): number[] => {
    if (field.kind !== "boolean") {
        return draft.picks;
    }

    if (draft.bool === undefined) {
        return [];
    }

    return [draft.bool ? 0 : 1];
};

/** The picks after one option is pressed: a checkbox toggles, a radio pressed again is cleared, as on the web. */
const nextPicks = (picked: number[], index: number, isMulti: boolean): number[] => {
    if (picked.includes(index)) {
        return isMulti ? picked.filter((pick) => pick !== index) : [];
    }

    return isMulti ? [...picked, index].toSorted((a, b) => a - b) : [index];
};

const ChoiceControl = ({ colors, describedBy, disabled, draft, field, label, onChange, register, text }: FieldViewProps & { describedBy: string; label: string }) => {
    const isMulti = field.kind === "multi_choice";
    const labels = field.kind === "boolean" ? [text.yes, text.no] : field.choices ?? [];
    const picked = pickedOf(field, draft);

    return (
        <View
            accessibilityHint={describedBy || undefined}
            accessibilityLabel={label}
            accessibilityRole={isMulti ? "list" : "radiogroup"}
            ref={(node) => register(field.id, node)}
        >
            {labels.map((option, index) => (
                <Option
                    checked={picked.includes(index)}
                    colors={colors}
                    disabled={disabled}
                    // The labels of a field are distinct (the desktop makes them so), and Yes and No differ.
                    key={option}
                    label={option}
                    multi={isMulti}
                    onPress={() => {
                        const [first] = nextPicks(picked, index, isMulti);

                        if (field.kind === "boolean") {
                            onChange({ bool: first === undefined ? undefined : first === 0 });
                        } else {
                            onChange({ picks: nextPicks(picked, index, isMulti) });
                        }
                    }}
                />
            ))}
        </View>
    );
};

const TextControl = ({ colors, describedBy, disabled, draft, error, field, label, onChange, register }: FieldViewProps & { describedBy: string; label: string }) => {
    const isLong = field.kind === "text" && field.format === undefined && (field.max === undefined || field.max > 120);

    return (
        <TextInput
            accessibilityHint={describedBy || undefined}
            accessibilityLabel={label}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!disabled}
            keyboardType={keyboardOf(field)}
            maxLength={field.kind === "text" && field.format === undefined ? maxLengthOf(field) : undefined}
            multiline={isLong}
            onChangeText={(value) => onChange({ text: value })}
            ref={(node) => register(field.id, node)}
            style={{
                borderColor: error === undefined ? colors.border : colors.error,
                borderRadius: 8,
                borderWidth: 1,
                color: colors.text,
                minHeight: MIN_TARGET,
                paddingHorizontal: 10,
                paddingVertical: 8,
            }}
            value={draft.text}
        />
    );
};

const FieldView = (props: FieldViewProps) => {
    const { colors, error, field, text } = props;
    const label = field.required ? `${field.label} (${text.required})` : field.label;
    const hint = hintOf(field, text);
    const describedBy = [field.description, hint].filter(Boolean).join(" ");
    const isChoice = ["boolean", "choice", "multi_choice"].includes(field.kind);

    return (
        <View style={{ gap: 4 }}>
            <Text style={{ color: colors.text, fontWeight: "600" }}>
                {field.label}
                {field.required ? <Text style={{ color: colors.error }}> *</Text> : null}
            </Text>
            {isChoice ? <ChoiceControl {...props} describedBy={describedBy} label={label} /> : <TextControl {...props} describedBy={describedBy} label={label} />}
            {field.description === undefined ? null : <Text style={{ color: colors.muted, fontSize: 12 }}>{field.description}</Text>}
            {hint === undefined ? null : <Text style={{ color: colors.muted, fontSize: 12 }}>{hint}</Text>}
            {error === undefined
                ? null
                : (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: colors.error, fontSize: 12 }}>
                    {error}
                </Text>
                )}
        </View>
    );
};

interface HostQuestionCardProps {
    agent: string;
    canWrite: boolean;
    card: CardState;
    onChange: (fieldId: string, patch: Partial<FieldDraft>) => void;
    onDecline: () => void;
    /** Scrolls the list so this control is in view. */
    onReveal: (node: unknown) => void;
    onSubmit: () => void;
    question: LiveHostQuestion;
    text: HostQuestionText;
    /** When the computer stops waiting, on this phone's clock. */
    until: number;
}

/**
 * One waiting question: the agent's words as plain text (never Markdown or a link), a native control per field, "Send answer" and "Decline".
 * Its draft belongs to the list (`useHostQuestions`), so it outlives the live query running again and the app going to the background.
 */
export const HostQuestionCard = ({ agent, canWrite, card, onChange, onDecline, onReveal, onSubmit, question, text, until }: HostQuestionCardProps) => {
    const colors = useColorScheme() === "dark" ? DARK : LIGHT;
    const nodes = useRef(new Map<string, unknown>());
    const { attempts, problems, send } = card;
    const isDisabled = send !== "idle" || !canWrite;
    const handled = useRef(attempts);

    // After a refused submit (and only then, not on each later edit) the first bad field takes focus and its error is said aloud, as the browser's own validation would.
    useEffect(() => {
        // The count is the only trigger: a changed `problems` or a new `onReveal` alone runs this again and stops here.
        if (handled.current === attempts) {
            return;
        }

        handled.current = attempts;

        const first = question.fields.find((field) => Object.hasOwn(problems, field.id));

        if (!first) {
            return;
        }

        const node = nodes.current.get(first.id) as { focus?: () => void } | null | undefined;
        const code = problems[first.id];

        if (node) {
            onReveal(node);

            // A group is a plain `View`: its `focus()` does nothing, so it takes accessibility focus; a text box takes the keyboard.
            if (["integer", "number", "text"].includes(first.kind)) {
                node.focus?.();
            } else {
                const handle = findNodeHandle(node as never);

                if (typeof handle === "number") {
                    AccessibilityInfo.setAccessibilityFocus(handle);
                }
            }
        }

        if (code !== undefined) {
            AccessibilityInfo.announceForAccessibility(`${first.label}: ${problemWords(text, code, first)}`);
        }
    }, [attempts, onReveal, problems, question.fields, text]);

    let status = text.waiting;

    if (send === "sending") {
        status = text.sending;
    } else if (send === "sent") {
        status = text.sent;
    }

    return (
        <View
            style={{ backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 12, borderWidth: 1, gap: 10, padding: 12 }}
        >
            <Text accessibilityRole="header" style={{ color: colors.muted, fontSize: 12 }}>
                {fill(text.hasQuestion, { agent })}
            </Text>
            <Text selectable style={{ color: colors.text, fontWeight: "600" }}>
                {question.message}
            </Text>
            <Text accessibilityLiveRegion="polite" style={{ color: colors.muted, fontSize: 12 }}>
                {status}
            </Text>
            <HostQuestionCountdown colors={colors} text={text} until={until} />
            {question.fields.map((field) => {
                const code = problems[field.id];

                return (
                    <FieldView
                        colors={colors}
                        disabled={isDisabled}
                        draft={card.draft[field.id] ?? EMPTY_FIELD}
                        error={code === undefined ? undefined : problemWords(text, code, field)}
                        field={field}
                        key={field.id}
                        onChange={(patch) => onChange(field.id, patch)}
                        register={(id, node) => {
                            nodes.current.set(id, node);
                        }}
                        text={text}
                    />
                );
            })}
            <Text style={{ color: colors.muted, fontSize: 12 }}>{text.noSecrets}</Text>
            {card.failure === undefined
                ? null
                : (
                <Text accessibilityRole="alert" style={{ color: colors.error }}>
                    {card.failure}
                </Text>
                )}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: send === "sending", disabled: isDisabled }}
                    disabled={isDisabled}
                    onPress={onSubmit}
                    style={{
                        alignItems: "center",
                        backgroundColor: colors.primary,
                        borderRadius: 8,
                        justifyContent: "center",
                        minHeight: MIN_TARGET,
                        opacity: isDisabled ? 0.5 : 1,
                        paddingHorizontal: 16,
                    }}
                >
                    <Text style={{ color: colors.primaryText, fontWeight: "600" }}>{text.send}</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isDisabled }}
                    disabled={isDisabled}
                    onPress={onDecline}
                    style={{ alignItems: "center", justifyContent: "center", minHeight: MIN_TARGET, opacity: isDisabled ? 0.5 : 1, paddingHorizontal: 16 }}
                >
                    <Text style={{ color: colors.text }}>{text.decline}</Text>
                </Pressable>
            </View>
        </View>
    );
};
