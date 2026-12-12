import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";

import type { ReturnedPrompt } from "./returned-prompts";

interface ReturnedPromptListProps {
    /** Whether Resend is off for every item: sending waits, or the phone is offline. */
    isResendBlocked: boolean;
    items: ReadonlyArray<ReturnedPrompt>;
    onDiscard: (id: string) => void;
    onResend: (item: ReturnedPrompt) => void;
    /** The items a resend is still settling: their Discard and Resend are off, in whichever screen began it. */
    resending: ReadonlySet<string>;
}

/** The most the list takes of the screen, so the message box stays in view with the keyboard open; it scrolls past this. */
const MAX_LIST_HEIGHT = 200;

/** A prompt, three lines of it until it is pressed: the full text is what Resend sends and Discard removes. */
const PromptText = ({ prompt }: { prompt: string }) => {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <Pressable
            accessibilityHint={isOpen ? "Shows less of this message." : "Shows the whole message."}
            accessibilityRole="button"
            accessibilityState={{ expanded: isOpen }}
            onPress={() => setIsOpen((open) => !open)}
        >
            <Text numberOfLines={isOpen ? undefined : 3} style={{ fontWeight: "600" }}>
                {prompt}
            </Text>
        </Pressable>
    );
};

/**
 * The prompts that did not go through, each its own item above the message box. Resend sends the prompt again under its own
 * id; Discard drops it. Nothing here is merged into the composer.
 */
export const ReturnedPromptList = ({ isResendBlocked, items, onDiscard, onResend, resending }: ReturnedPromptListProps) => {
    if (items.length === 0) {
        return null;
    }

    return (
        <ScrollView
            accessibilityLabel="Not sent"
            contentContainerStyle={{ gap: 8, padding: 12 }}
            keyboardShouldPersistTaps="handled"
            style={{ borderTopColor: "#ddd", borderTopWidth: 1, flexGrow: 0, maxHeight: MAX_LIST_HEIGHT }}
        >
            {items.map((item) => {
                const isSettling = resending.has(item.id);

                return (
                <View key={item.id} style={{ borderColor: "#ccc", borderRadius: 8, borderWidth: 1, gap: 6, padding: 10 }}>
                    <PromptText prompt={item.prompt} />
                    <Text style={{ color: "#555", fontSize: 12 }}>{item.reason}</Text>
                    <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                        <Pressable
                            accessibilityHint="Removes this message from the list. It is not sent."
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isSettling }}
                            disabled={isSettling}
                            onPress={() => onDiscard(item.id)}
                            style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
                        >
                            <Text>Discard</Text>
                        </Pressable>
                        <Pressable
                            accessibilityHint="Sends this message again, unchanged."
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isResendBlocked || isSettling }}
                            disabled={isResendBlocked || isSettling}
                            onPress={() => onResend(item)}
                            style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
                        >
                            <Text style={{ fontWeight: "600" }}>Resend</Text>
                        </Pressable>
                    </View>
                </View>
                );
            })}
        </ScrollView>
    );
};
