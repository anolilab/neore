import { ScrollView, Text } from "react-native";

import { useWriteControl } from "@/offline/offline-context";

import { COLORS } from "../../lib/colors";
import { SubAgentQuestionCard } from "./sub-agent-question-card";
import { subAgentQuestionText } from "./text";
import { useSubAgentQuestions } from "./use-sub-agent-questions";

/** The most the cards take of the screen, so the message box stays in view with the keyboard open; they scroll past this. */
const MAX_HEIGHT = 320;

/**
 * The questions waiting for the person's answer in this chat: those its sub-agents ask, or, in a sub-agent's own chat, its question.
 * Mounted once per chat and account (the screen keys it), shown only from a live read of the server. Nothing when none waits.
 */
export const SubAgentQuestions = ({ threadId }: { threadId: string | undefined }) => {
    const { cut, questions } = useSubAgentQuestions(threadId);
    // The answer is a write that resumes the run: off offline and while the connection is being checked, like approving.
    const approve = useWriteControl("approve");

    if (questions.length === 0) {
        return null;
    }

    return (
        <ScrollView style={{ maxHeight: MAX_HEIGHT }}>
            {questions.map((request) => (
                <SubAgentQuestionCard canWrite={!approve.disabled} key={request.approvalId} request={request} writeReason={approve.reason} />
            ))}
            {cut ? <Text style={{ color: COLORS.quiet, fontSize: 12, paddingHorizontal: 12, paddingVertical: 4 }}>{subAgentQuestionText().moreWaiting}</Text> : null}
        </ScrollView>
    );
};
