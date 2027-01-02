import { isCommandReportMessage } from "@neore/chat-ui/utils/command-report";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";

import type { UIMessage } from "@/lib/agent";

/**
 * The user prompt an assistant message answered: the nearest user message before it. Empty for a reply to a command's
 * report: nobody typed that, so the person writes the case's input.
 */
const findPrompt = (messages: ReadonlyArray<UIMessage>, messageId: string): string => {
    const index = messages.findIndex((message) => message.id === messageId);

    for (let position = index - 1; position >= 0; position -= 1) {
        const candidate = messages[position];

        if (candidate?.role === "user") {
            return isCommandReportMessage(candidate) ? "" : getVisibleUserText(candidate);
        }
    }

    return "";
};

export default findPrompt;
