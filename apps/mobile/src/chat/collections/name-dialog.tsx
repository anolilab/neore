import { useState } from "react";
import { Modal, Pressable, Text, TextInput, View } from "react-native";

import { COLORS } from "../../lib/colors";
import type { CollectionColor } from "./actions";
import { COLLECTION_COLORS, COLLECTION_NAME_MAX_LENGTH } from "./actions";
import { dotColor } from "./header-line";
import type { CollectionText } from "./text";

interface NameDialogProps {
    initial: { color: CollectionColor; name: string };
    onCancel: () => void;
    onSave: (values: { color: CollectionColor; name: string }) => void;
    text: CollectionText;
    title: string;
}

/** Name and colour of a collection, for a new one and for editing. The name is trimmed here; the backend checks it again. */
export const NameDialog = ({ initial, onCancel, onSave, text, title }: NameDialogProps) => {
    const [name, setName] = useState(initial.name);
    const [color, setColor] = useState(initial.color);
    const trimmed = name.trim();

    return (
        <Modal animationType="fade" onRequestClose={onCancel} transparent visible>
            <View style={{ backgroundColor: "rgba(0, 0, 0, 0.4)", flex: 1, justifyContent: "center", padding: 24 }}>
                <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, borderRadius: 12, gap: 12, padding: 16 }}>
                    <Text accessibilityRole="header" style={{ color: COLORS.ink, fontWeight: "600" }}>
                        {title}
                    </Text>
                    <TextInput
                        accessibilityLabel={text.nameLabel}
                        autoFocus
                        maxLength={COLLECTION_NAME_MAX_LENGTH}
                        onChangeText={setName}
                        placeholder={text.nameLabel}
                        style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, color: COLORS.ink, minHeight: 44, paddingHorizontal: 12 }}
                        value={name}
                    />
                    <Text style={{ color: COLORS.ink }}>{text.colorLabel}</Text>
                    <View accessibilityRole="radiogroup" style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                        {COLLECTION_COLORS.map((option) => (
                            <Pressable
                                accessibilityLabel={text.colors[option]}
                                accessibilityRole="radio"
                                accessibilityState={{ checked: option === color }}
                                key={option}
                                onPress={() => setColor(option)}
                                style={{ alignItems: "center", height: 44, justifyContent: "center", width: 44 }}
                            >
                                <View
                                    style={{
                                        backgroundColor: dotColor(option),
                                        borderColor: COLORS.ink,
                                        borderRadius: 14,
                                        borderWidth: option === color ? 3 : 0,
                                        height: 28,
                                        width: 28,
                                    }}
                                />
                            </Pressable>
                        ))}
                    </View>
                    <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
                        <Pressable accessibilityRole="button" onPress={onCancel} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 16 }}>
                            <Text style={{ color: COLORS.ink }}>{text.cancel}</Text>
                        </Pressable>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ disabled: trimmed.length === 0 }}
                            disabled={trimmed.length === 0}
                            onPress={() => onSave({ color, name: trimmed })}
                            style={{ justifyContent: "center", minHeight: 44, opacity: trimmed.length === 0 ? 0.5 : 1, paddingHorizontal: 16 }}
                        >
                            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.save}</Text>
                        </Pressable>
                    </View>
                </View>
            </View>
        </Modal>
    );
};
