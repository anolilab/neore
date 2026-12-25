import { Modal, Pressable, StyleSheet, Text, View } from "react-native";

import { COLORS } from "../../lib/colors";

export interface SheetOption {
    isDestructive?: boolean;
    key: string;
    label: string;
    onPress: () => void;
}

interface ActionSheetProps {
    cancelLabel: string;
    onClose: () => void;
    options: ReadonlyArray<SheetOption>;
    title: string;
}

/** A list of choices over the screen: a press outside it, or Cancel, closes it. */
export const ActionSheet = ({ cancelLabel, onClose, options, title }: ActionSheetProps) => (
    <Modal animationType="fade" onRequestClose={onClose} transparent visible>
        <View style={{ backgroundColor: "rgba(0, 0, 0, 0.4)", flex: 1, justifyContent: "flex-end" }}>
            {/* A sibling of the sheet, not its parent: an accessible parent would group the choices into one element for a screen reader. */}
            <Pressable accessibilityLabel={cancelLabel} accessibilityRole="button" onPress={onClose} style={StyleSheet.absoluteFill} />
            <View accessibilityViewIsModal style={{ backgroundColor: COLORS.paper, borderTopLeftRadius: 12, borderTopRightRadius: 12, padding: 8 }}>
                <Text accessibilityRole="header" numberOfLines={1} style={{ color: COLORS.ink, fontWeight: "600", padding: 12 }}>
                    {title}
                </Text>
                {options.map((option) => (
                    <Pressable
                        accessibilityRole="button"
                        key={option.key}
                        onPress={option.onPress}
                        style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}
                    >
                        <Text style={{ color: option.isDestructive ? COLORS.error : COLORS.ink }}>{option.label}</Text>
                    </Pressable>
                ))}
                <Pressable accessibilityRole="button" onPress={onClose} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}>
                    <Text style={{ color: COLORS.ink }}>{cancelLabel}</Text>
                </Pressable>
            </View>
        </View>
    </Modal>
);
