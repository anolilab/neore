import { Pressable, Text } from "react-native";

import type { SuggestionText } from "./text";

/** The suggested next prompt, above an empty message box: a press puts it in the box, and nothing is sent. */
export const SuggestedPrompt = ({ onAccept, prompt, text }: { onAccept: () => void; prompt: string; text: SuggestionText }) => (
    <Pressable
        accessibilityHint={text.hint}
        accessibilityLabel={`${text.label}: ${prompt}`}
        accessibilityRole="button"
        onPress={onAccept}
        style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 12, paddingTop: 8 }}
    >
        <Text numberOfLines={2} style={{ opacity: 0.6 }}>
            {prompt}
        </Text>
        <Text style={{ fontSize: 11, opacity: 0.6 }}>{text.hint}</Text>
    </Pressable>
);
