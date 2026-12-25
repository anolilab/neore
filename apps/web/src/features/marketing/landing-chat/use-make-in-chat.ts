import { useChatActions } from "@/features/chat/core/context/chat-context";

import useOpenMode from "./use-open-mode";

/** Opens a new chat in this mode with the words as its draft. */
const useMakeInChat = (mode: "image" | "text" | "video"): ((prompt: string) => void) => {
    const openMode = useOpenMode(mode);
    const { sendMessage } = useChatActions();

    return (prompt) => {
        openMode();
        void sendMessage(prompt);
    };
};

export default useMakeInChat;
