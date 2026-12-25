import { Link } from "expo-router";
import { Pressable, Text } from "react-native";

import { COLORS } from "../lib/colors";
import type { UnsavedChat } from "./returned-prompts";

interface UnsavedChatRowProps {
    chat: UnsavedChat;
}

/** The list's row for a new chat that was left with messages that did not go through: it reopens that chat, with them. */
export const UnsavedChatRow = ({ chat }: UnsavedChatRowProps) => {
    const messages = chat.count === 1 ? "1 message" : `${String(chat.count)} messages`;
    const status = chat.mayHaveBeenSent ? `${messages} may have been sent` : `${messages} not sent`;

    return (
        <Link asChild href={`/chat/new?unsaved=${encodeURIComponent(chat.key)}`}>
            <Pressable accessibilityHint={chat.mayHaveBeenSent ? "Opens this new chat with its messages, which may have been sent." : "Opens this new chat with the messages that were not sent."} accessibilityRole="link" style={{ padding: 16 }}>
                <Text numberOfLines={1}>{chat.preview}</Text>
                <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{status}</Text>
            </Pressable>
        </Link>
    );
};
