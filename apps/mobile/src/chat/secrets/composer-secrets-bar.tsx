import { Pressable, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";

import type { DraftSecrets } from "./held-secrets";
import type { SecretText } from "./text";

/** The secrets of the draft that are kept out of it, above the message box: a press opens their review. */
export const ComposerSecretsBar = ({ onReview, read, text, words }: { onReview: () => void; read: DraftSecrets["read"]; text: string; words: SecretText }) => {
    const { missing, secrets } = read(text);
    const ids = [...secrets.map(({ id }) => id), ...missing];

    if (ids.length === 0) {
        return null;
    }

    const label = fill(words.chip, { id: ids.join(", ") });

    return (
        <Pressable
            accessibilityLabel={`${label}. ${words.review}`}
            accessibilityRole="button"
            onPress={onReview}
            style={{ borderTopColor: COLORS.line, borderTopWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}
        >
            <View style={{ flexDirection: "row", gap: 12, justifyContent: "space-between" }}>
                <Text numberOfLines={2} style={{ color: COLORS.ink, flex: 1 }}>
                    {label}
                </Text>
                <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{words.review}</Text>
            </View>
        </Pressable>
    );
};

/** Opens the form for a secret the person adds by hand, so it never has to be typed in a message. */
export const AddSecretButton = ({ control, label, onPress }: { control: { disabled: boolean; reason: string | undefined }; label: string; onPress: () => void }) => (
    <Pressable
        accessibilityHint={control.reason}
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ disabled: control.disabled }}
        disabled={control.disabled}
        onPress={onPress}
        style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: control.disabled ? 0.5 : 1 }}
    >
        <Text maxFontSizeMultiplier={1.3}>🔑</Text>
    </Pressable>
);
