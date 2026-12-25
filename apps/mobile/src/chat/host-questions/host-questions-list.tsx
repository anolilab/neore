import type { ComponentRef } from "react";
import { useRef } from "react";
import { findNodeHandle, Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";

import type { QuestionClient } from "./api";
import { HostQuestionCard } from "./host-question-card";
import type { HostQuestionText } from "./text";
import type { HostQuestionsState } from "./use-host-questions";
import { useHostQuestions } from "./use-host-questions";

/** The part of the window the questions may take: the message box and the keyboard must stay in view, so a long form scrolls inside this. */
const WINDOW_SHARE = 0.55;

interface ScrollProps {
    agent: string;
    canWrite: boolean;
    state: HostQuestionsState;
    text: HostQuestionText;
}

const QuestionScroll = ({ agent, canWrite, state, text }: ScrollProps) => {
    const { height } = useWindowDimensions();
    const scroll = useRef<ComponentRef<typeof ScrollView>>(null);

    // Brings a control to the top of the list, measured against the list itself.
    const reveal = (node: unknown) => {
        const list = scroll.current;
        const handle = list === null ? null : findNodeHandle(list);
        const target = node as { measureLayout?: (relativeTo: number, onSuccess: (x: number, y: number) => void, onFail: () => void) => void };

        if (list !== null && typeof handle === "number" && typeof target.measureLayout === "function") {
            target.measureLayout(handle, (_x, y) => list.scrollTo({ animated: true, y: Math.max(0, y - 8) }), () => {});
        }
    };

    return (
        <ScrollView
            accessibilityLabel={text.questionsLabel}
            contentContainerStyle={{ gap: 8, padding: 12 }}
            keyboardShouldPersistTaps="handled"
            ref={scroll}
            style={{ flexGrow: 0, flexShrink: 1, maxHeight: Math.round(height * WINDOW_SHARE) }}
        >
            {state.questions.map((question) => (
                <HostQuestionCard
                    agent={agent}
                    canWrite={canWrite}
                    card={state.cardOf(question)}
                    key={question.requestId}
                    onChange={(fieldId, patch) => state.edit(question, fieldId, patch)}
                    onDecline={() => state.decline(question)}
                    onReveal={reveal}
                    onSubmit={() => state.submit(question)}
                    question={question}
                    text={text}
                    until={question.expiresAt - state.skew}
                />
            ))}
        </ScrollView>
    );
};

interface ListProps {
    agent: string;
    canWrite: boolean;
    client: () => QuestionClient;
    enabled: boolean;
    locale?: string;
    text: HostQuestionText;
    threadId: string | undefined;
}

/**
 * The questions a coding agent's live turn waits on, above the message box where the returned prompts sit. It is always mounted and keeps
 * the drafts (`useHostQuestions`), so a keystroke renders this and not the chat screen. Each card is keyed by its request id, so its draft is
 * its own. Nothing shows when none waits.
 */
export const HostQuestionList = ({ agent, canWrite, client, enabled, locale, text, threadId }: ListProps) => {
    const state = useHostQuestions({ client, enabled, locale, threadId });

    // The agent may be waiting on an answer the person cannot see: said, never shown as "nothing asked".
    if (state.hasFailed) {
        return (
            <View style={{ alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 12 }}>
                <Text accessibilityRole="alert" style={{ flexShrink: 1 }}>{text.loadFailed}</Text>
                <Pressable accessibilityRole="button" onPress={state.retry} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 8 }}>
                    <Text style={{ fontWeight: "600" }}>{text.tryAgain}</Text>
                </Pressable>
            </View>
        );
    }

    if (state.questions.length === 0) {
        return null;
    }

    return <QuestionScroll agent={agent} canWrite={canWrite} state={state} text={text} />;
};
