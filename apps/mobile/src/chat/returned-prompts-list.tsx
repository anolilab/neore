import { useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { COLORS } from "../lib/colors";
import type { ReturnedPrompt } from "./returned-prompts";
import { messageTextOf } from "./returned-prompts";

interface ReturnedPromptListProps {
    /** Whether Resend is off for every item: sending waits, or the phone is offline. */
    isResendBlocked: boolean;
    items: ReadonlyArray<ReturnedPrompt>;
    /** The items that are on the phone: any other says that it is gone when the app is closed. */
    kept: ReadonlySet<string>;
    onDiscard: (id: string) => void;
    /** Takes the files out of an item, whose uploads the server may have deleted by now. */
    onRemoveFiles: (id: string) => void;
    onResend: (item: ReturnedPrompt) => void;
    /** The items a resend is still settling: their Discard and Resend are off, in whichever screen began it. */
    resending: ReadonlySet<string>;
}

/** The start of a prompt, to tell the actions of several items apart by ear. */
const preview = (prompt: string): string => {
    if (prompt.length <= 40) {
        return prompt;
    }

    return `${prompt.slice(0, 40)}…`;
};

/** Why an item goes when the app is closed, unlike the others. */
const MEMORY_ONLY: Record<NonNullable<ReturnedPrompt["memoryOnly"]> | "not_kept", string> = {
    not_kept: "It could not be saved on this phone: it is gone when the app is closed.",
    review: "It quotes files on your computer, so it is not saved on this phone: it is gone when the app is closed.",
    secret: "It holds a secret, so it is not saved on this phone: it is gone when the app is closed.",
    too_long: "It is too long to be saved on this phone: it is gone when the app is closed.",
};

/** The most the list takes of the screen, so the message box stays in view with the keyboard open; it scrolls past this. */
const MAX_LIST_HEIGHT = 200;

/**
 * A prompt as three lines, and a button that opens all of it in a read-only view of its own, which scrolls and follows the
 * system text size. Opening it changes nothing of the item, and it has no Resend or Discard.
 */
const PromptText = ({ prompt }: { prompt: string }) => {
    const [isOpen, setIsOpen] = useState(false);
    const insets = useSafeAreaInsets();
    const close = () => setIsOpen(false);

    return (
        <View style={{ gap: 4 }}>
            <Text numberOfLines={3} style={{ fontWeight: "600" }}>
                {prompt}
            </Text>
            <Pressable
                accessibilityHint="Opens the whole message to read. Nothing is sent."
                accessibilityRole="button"
                onPress={() => setIsOpen(true)}
                style={{ alignItems: "center", alignSelf: "flex-start", justifyContent: "center", minHeight: 44, minWidth: 44 }}
            >
                <Text style={{ textDecorationLine: "underline" }}>View full message</Text>
            </Pressable>
            <Modal animationType="none" onRequestClose={close} visible={isOpen}>
                {/* The view is the whole screen: VoiceOver's escape gesture closes it, and the first line clears the status bar or cutout. */}
                <View accessibilityViewIsModal onAccessibilityEscape={close} style={{ flex: 1, gap: 12, padding: 16, paddingTop: insets.top + 16 }}>
                    <ScrollView accessibilityLabel="Full message" style={{ flex: 1 }}>
                        <Text selectable>{prompt}</Text>
                    </ScrollView>
                    <Pressable
                        accessibilityRole="button"
                        onPress={close}
                        style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44 }}
                    >
                        <Text style={{ fontWeight: "600" }}>Close</Text>
                    </Pressable>
                </View>
            </Modal>
        </View>
    );
};

/**
 * The prompts that did not go through, each its own item above the message box. Resend sends the prompt again under its own
 * id; Discard drops it. Nothing here is merged into the composer.
 */
export const ReturnedPromptList = ({ isResendBlocked, items, kept, onDiscard, onRemoveFiles, onResend, resending }: ReturnedPromptListProps) => {
    if (items.length === 0) {
        return null;
    }

    return (
        <ScrollView
            accessibilityLabel="Not sent"
            contentContainerStyle={{ gap: 8, padding: 12 }}
            keyboardShouldPersistTaps="handled"
            style={{ borderTopColor: COLORS.line, borderTopWidth: 1, flexGrow: 0, maxHeight: MAX_LIST_HEIGHT }}
        >
            {items.map((item, index) => {
                const isSettling = resending.has(item.id);
                const memoryOnly = item.memoryOnly ?? (kept.has(item.id) ? undefined : "not_kept");
                const message = messageTextOf(item.prompt, item.files);
                // The place in the list tells two prompts that start alike apart.
                const place = `message ${String(index + 1)} of ${String(items.length)}: ${preview(message)}`;

                return (
                <View key={item.id} style={{ borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, gap: 6, padding: 10 }}>
                    <PromptText prompt={message} />
                    <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{item.reason}</Text>
                    {memoryOnly === undefined ? null : <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{MEMORY_ONLY[memoryOnly]}</Text>}
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
                        <Pressable
                            accessibilityHint="Removes this message from the list. It is not sent."
                            accessibilityLabel={`Discard, ${place}`}
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isSettling }}
                            disabled={isSettling}
                            onPress={() => onDiscard(item.id)}
                            style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isSettling ? 0.4 : 1, paddingHorizontal: 12 }}
                        >
                            <Text>Discard</Text>
                        </Pressable>
                        {/* Without its files it is another message, under an id of its own: not one the server may hold already. */}
                        {item.files === undefined || item.prompt === "" || item.mayHaveBeenSent === true
                            ? null
                            : (
                            <Pressable
                                accessibilityHint="Keeps the text of this message, without its files. Nothing is sent."
                                accessibilityLabel={`Remove files, ${place}`}
                                accessibilityRole="button"
                                accessibilityState={{ disabled: isSettling }}
                                disabled={isSettling}
                                onPress={() => onRemoveFiles(item.id)}
                                style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isSettling ? 0.4 : 1, paddingHorizontal: 12 }}
                            >
                                <Text>Remove files</Text>
                            </Pressable>
                            )}
                        <Pressable
                            accessibilityHint="Sends this message again, unchanged."
                            accessibilityLabel={`Resend, ${place}`}
                            accessibilityRole="button"
                            accessibilityState={{ disabled: isResendBlocked || isSettling }}
                            disabled={isResendBlocked || isSettling}
                            onPress={() => onResend(item)}
                            style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isResendBlocked || isSettling ? 0.4 : 1, paddingHorizontal: 12 }}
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
