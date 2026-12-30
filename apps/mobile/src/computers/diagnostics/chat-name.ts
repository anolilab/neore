import type { DiagnosticsText } from "./text";
import type { ChatOf } from "./use-usage";

/** A locked chat has no title here: the server sends none. */
export const chatName = (chat: ReturnType<ChatOf>, text: DiagnosticsText): string => {
    if (chat === "gone") {
        return text.goneChat;
    }

    return chat?.isLocked === true ? text.lockedChat : chat?.title ?? text.unknownChat;
};
