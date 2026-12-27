import { KeyboardAvoidingView, Modal, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { useWriteControl } from "@/offline/offline-context";

import { BUTTON, ERROR_TEXT, HEADING, QUIET_BUTTON } from "./styles";

/** A box to write a comment or a reply in, over the screen. A save that fails keeps the text and says why. */
export const TextDialog = ({
    body,
    cancelLabel,
    error,
    isBusy,
    label,
    maxLength,
    note,
    onCancel,
    onChange,
    onClose,
    onSave,
    saveLabel,
    savingLabel,
    title,
}: {
    body: string;
    cancelLabel: string;
    error: string | undefined;
    isBusy: boolean;
    label: string;
    maxLength?: number;
    note?: string;
    onCancel: () => void;
    onChange: (body: string) => void;
    /** Android's back: closes without dropping the text, which Cancel does. */
    onClose: () => void;
    onSave: () => void;
    saveLabel: string;
    savingLabel: string;
    title: string;
}) => {
    const control = useWriteControl("composer");
    const isOff = control.disabled || isBusy || body.trim() === "";

    return (
        <Modal animationType="fade" onRequestClose={onClose} transparent visible>
            {/* The keyboard is open for as long as the box is: what it covers is taken off the height, and the rest scrolls. */}
            <KeyboardAvoidingView behavior="padding" style={{ backgroundColor: "rgba(0, 0, 0, 0.4)", flex: 1 }}>
                <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: "center", padding: 24 }} keyboardShouldPersistTaps="handled">
                    <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, borderRadius: 12, gap: 12, padding: 16 }}>
                        <Text accessibilityRole="header" numberOfLines={3} style={{ ...HEADING, color: COLORS.ink }}>
                            {title}
                        </Text>
                        {note === undefined ? null : <Text style={{ color: COLORS.ink }}>{note}</Text>}
                        <TextInput
                            accessibilityLabel={label}
                            autoFocus
                            editable={!isBusy}
                            maxLength={maxLength}
                            multiline
                            onChangeText={onChange}
                            placeholder={label}
                            placeholderTextColor={COLORS.quiet}
                            style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, color: COLORS.ink, maxHeight: 200, minHeight: 88, padding: 12 }}
                            value={body}
                        />
                        {error === undefined ? null : <Text accessibilityRole="alert" style={ERROR_TEXT}>{error}</Text>}
                        {control.reason === undefined ? null : <Text style={{ color: COLORS.ink }}>{control.reason}</Text>}
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ busy: isBusy, disabled: isOff }}
                            disabled={isOff}
                            onPress={onSave}
                            style={{ ...BUTTON, opacity: isOff ? 0.5 : 1 }}
                        >
                            <Text style={{ color: COLORS.paper }}>{isBusy ? savingLabel : saveLabel}</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" onPress={onCancel} style={QUIET_BUTTON}>
                            <Text style={{ color: COLORS.ink }}>{cancelLabel}</Text>
                        </Pressable>
                    </View>
                </ScrollView>
            </KeyboardAvoidingView>
        </Modal>
    );
};
