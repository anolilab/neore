import { isRateLimitedError } from "@lunora/client";
import { ASK_USER_ANSWER_MAX } from "@neore/backend/ask-user-limits";
import { useRef, useState } from "react";
import { AccessibilityInfo, Pressable, Text, TextInput, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";

import { COLORS } from "../../lib/colors";
import type { SubAgentQuestion } from "./api";
import { answerSubAgentQuestion } from "./api";
import type { QuestionDraft, QuestionShape, Reply } from "./questions";
import { answerFieldsOf, areAllAnswered, EMPTY_DRAFT, shapeOf, toggleChoice } from "./questions";
import type { SubAgentQuestionText } from "./text";
import { subAgentQuestionText } from "./text";

type Done = "alreadyAnswered" | "dismissed" | "sent";

const BUTTON_STYLE = { alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 } as const;
const INPUT_STYLE = { borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, minHeight: 44, padding: 8 } as const;
const HINT_STYLE = { color: COLORS.quiet, fontSize: 12 } as const;

/** The end of a send: another screen answering first is the same end, a dismissal is told apart from an answer. */
const doneOf = (isAlreadyResolved: boolean, reply: Reply): Done => {
    if (isAlreadyResolved) {
        return "alreadyAnswered";
    }

    return reply.kind === "dismiss" ? "dismissed" : "sent";
};

const doneText = (text: SubAgentQuestionText, done: Done): string => ({ alreadyAnswered: text.alreadyAnswered, dismissed: text.dismissed, sent: text.sent })[done];

/** A choice the person can press: a checkbox when several may be picked, a radio when one is picked among others, a plain button when pressing it sends. */
const ChoiceButton = ({ choice, disabled, isSelected, onPress, role }: { choice: string; disabled: boolean; isSelected: boolean; onPress: () => void; role: "button" | "checkbox" | "radio" }) => (
    <Pressable
        accessibilityRole={role}
        accessibilityState={role === "button" ? { disabled } : { checked: isSelected, disabled }}
        disabled={disabled}
        onPress={onPress}
        style={{ ...BUTTON_STYLE, alignItems: "flex-start", borderColor: isSelected ? COLORS.ink : COLORS.line, borderRadius: 8, borderWidth: 1, opacity: disabled ? 0.5 : 1 }}
    >
        <Text style={{ fontWeight: isSelected ? "600" : "400" }}>{choice}</Text>
    </Pressable>
);

/** A single question: its text, suggested answers that send at once, and a box for the person's own words. */
const SingleForm = ({
    isBlocked,
    onChangeText,
    onChoose,
    shape,
    text,
    typed,
}: {
    isBlocked: boolean;
    onChangeText: (value: string) => void;
    onChoose: (choice: string) => void;
    shape: Extract<QuestionShape, { kind: "single" }>;
    text: SubAgentQuestionText;
    typed: string;
}) => (
    <>
        {shape.question === "" ? null : <Text accessibilityRole="header" style={{ fontWeight: "600" }}>{shape.question}</Text>}
        {shape.choices.length > 0
            ? (
            <View accessibilityLabel={text.pickOne} style={{ gap: 6 }}>
                {shape.choices.map((choice) => (
                    <ChoiceButton choice={choice} disabled={isBlocked} isSelected={false} key={choice} onPress={() => onChoose(choice)} role="button" />
                ))}
            </View>
            )
            : null}
        <TextInput
            accessibilityLabel={text.answerLabel}
            editable={!isBlocked}
            maxLength={ASK_USER_ANSWER_MAX}
            multiline
            onChangeText={onChangeText}
            placeholder={text.answerLabel}
            style={INPUT_STYLE}
            value={typed}
        />
    </>
);

/** A card of several questions: each with its choices (checkboxes when several may be picked) and a note. */
const SeveralForm = ({
    drafts,
    isBlocked,
    onChange,
    shape,
    text,
}: {
    drafts: ReadonlyArray<QuestionDraft>;
    isBlocked: boolean;
    onChange: (index: number, patch: Partial<QuestionDraft>) => void;
    shape: Extract<QuestionShape, { kind: "several" }>;
    text: SubAgentQuestionText;
}) => (
    <>
        {shape.questions.map((entry, index) => {
            const draft = drafts[index] ?? EMPTY_DRAFT;

            return (
                <View key={entry.question} style={{ gap: 6 }}>
                    <Text accessibilityRole="header" style={{ fontWeight: "600" }}>{entry.question}</Text>
                    {entry.choices.length > 0 ? <Text style={HINT_STYLE}>{entry.isMultiSelect ? text.pickMany : text.pickOne}</Text> : null}
                    {entry.choices.map((choice) => (
                        <ChoiceButton
                            choice={choice}
                            disabled={isBlocked}
                            isSelected={draft.selected.includes(choice)}
                            key={choice}
                            onPress={() => onChange(index, { selected: toggleChoice(draft.selected, choice, entry.isMultiSelect) })}
                            role={entry.isMultiSelect ? "checkbox" : "radio"}
                        />
                    ))}
                    <TextInput
                        accessibilityLabel={`${text.noteLabel}: ${entry.question}`}
                        editable={!isBlocked}
                        maxLength={ASK_USER_ANSWER_MAX}
                        multiline
                        onChangeText={(note) => onChange(index, { note })}
                        placeholder={text.noteLabel}
                        style={INPUT_STYLE}
                        value={draft.note}
                    />
                </View>
            );
        })}
    </>
);

/**
 * One question a waiting sub-agent asks, answered here: a single question by a pick or typed text, a card of several by one pick or
 * note each. The answer is `answerAskUser` on the sub-agent's own (child) thread, with no files, online only; an answer lets the run
 * continue, which closes its other open requests unanswered, and the card says so. A failed send puts the form back with the reason.
 */
export const SubAgentQuestionCard = ({ canWrite, request, writeReason }: { canWrite: boolean; request: SubAgentQuestion; writeReason: string | undefined }) => {
    const text = subAgentQuestionText();
    const shape = shapeOf(request.question);
    const [typed, setTyped] = useState("");
    const [drafts, setDrafts] = useState<QuestionDraft[]>([]);
    const [pending, setPending] = useState(false);
    // Set at the press itself: `pending` is state, so two presses in one frame would both read it unset and send twice.
    const isSending = useRef(false);
    const [done, setDone] = useState<Done | undefined>(undefined);
    const [error, setError] = useState<string | undefined>(undefined);
    const heading = fill(shape.kind === "several" ? text.headingMany : text.headingOne, { name: request.skillSlug ? `/${request.skillSlug}` : text.subAgent });

    if (done !== undefined) {
        return (
            <View accessibilityRole="summary" style={{ borderColor: COLORS.line, borderRadius: 12, borderWidth: 1, gap: 4, margin: 12, padding: 12 }}>
                <Text style={{ fontWeight: "600" }}>{heading}</Text>
                <Text accessibilityLiveRegion="polite">{doneText(text, done)}</Text>
            </View>
        );
    }

    const submit = async (reply: Reply) => {
        const fields = answerFieldsOf(reply);

        // Read at the press: a keyboard's return key bypasses a disabled button.
        if (pending || !canWrite || fields === undefined || isSending.current) {
            return;
        }

        isSending.current = true;
        setPending(true);
        setError(undefined);

        await withFinally(
            async () => {
                await withCatch(
                    async () => {
                        const result = await answerSubAgentQuestion(getClient(), { approvalId: request.approvalId, childThreadId: request.childThreadId, fields });
                        const next = doneOf(result.alreadyResolved, reply);

                        setDone(next);
                        AccessibilityInfo.announceForAccessibility(doneText(text, next));
                    },
                    (failure) => {
                        const message = isRateLimitedError(failure) ? text.rateLimited : text.failed;

                        setError(message);
                        AccessibilityInfo.announceForAccessibility(message);
                    },
                );
            },
            () => {
                isSending.current = false;
                setPending(false);
            },
        );
    };

    const updateDraft = (index: number, patch: Partial<QuestionDraft>) => {
        const count = shape.kind === "several" ? shape.questions.length : 0;

        setDrafts((current) => Array.from({ length: count }, (_unused, position) => {
            const base = current[position] ?? EMPTY_DRAFT;

            return position === index ? { ...base, ...patch } : base;
        }));
    };

    const isBlocked = pending || !canWrite;
    const canSend = shape.kind === "several" ? areAllAnswered(shape.questions, drafts) : typed.trim().length > 0;
    const isSendOff = isBlocked || !canSend;
    const send = () => submit(shape.kind === "several" ? { drafts, kind: "answers", questions: shape.questions } : { answer: typed, kind: "answer" });

    return (
        <View accessibilityLabel={heading} style={{ borderColor: COLORS.ink, borderRadius: 12, borderWidth: 1, gap: 8, margin: 12, padding: 12 }}>
            <Text style={{ color: COLORS.quiet }}>{heading}</Text>
            <Text style={HINT_STYLE}>{text.waiting}</Text>
            {shape.kind === "single"
                ? <SingleForm isBlocked={isBlocked} onChangeText={setTyped} onChoose={(choice) => submit({ answer: choice, kind: "answer" })} shape={shape} text={text} typed={typed} />
                : <SeveralForm drafts={drafts} isBlocked={isBlocked} onChange={updateDraft} shape={shape} text={text} />}
            {request.othersOpen > 0 ? <Text style={HINT_STYLE}>{text.othersWaiting}</Text> : null}
            {error ? <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{error}</Text> : null}
            {!canWrite && writeReason ? <Text accessibilityRole="alert" style={HINT_STYLE}>{writeReason}</Text> : null}
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: pending, disabled: isBlocked }}
                    disabled={isBlocked}
                    onPress={() => submit({ kind: "dismiss" })}
                    style={{ ...BUTTON_STYLE, opacity: isBlocked ? 0.5 : 1 }}
                >
                    <Text>{text.dismiss}</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: pending, disabled: isSendOff }}
                    disabled={isSendOff}
                    onPress={send}
                    style={{ ...BUTTON_STYLE, backgroundColor: COLORS.ink, borderRadius: 8, opacity: isSendOff ? 0.5 : 1 }}
                >
                    <Text style={{ color: COLORS.paper, fontWeight: "600" }}>{pending ? text.sending : text.send}</Text>
                </Pressable>
            </View>
        </View>
    );
};
