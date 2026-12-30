import { LegendList } from "@legendapp/list/react-native";
import { useMemo } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { COLORS } from "@/lib/colors";

import type { ShownRow } from "../chunk-batcher";
import type { OwnMessage } from "./own-messages";
import { ownMessagesOf } from "./own-messages";
import { ownMessagesText } from "./text";

const keyOf = ({ id }: OwnMessage): string => id;

interface OwnMessagesSheetProps {
    canLoadOlder: boolean;
    isLoadingOlder: boolean;
    /** Whether the list holds all of the chat's: it says so when not. */
    isWhole: boolean;
    onClose: () => void;
    onLoadOlder: () => void;
    onPick: (id: string) => void;
    /** The message being read, counted from 1. */
    position: number | undefined;
    rows: ReadonlyArray<ShownRow>;
}

/** The person's own messages in this chat, oldest first, as loaded. It holds nothing of its own: rows that leave the chat leave it too. */
export const OwnMessagesSheet = ({ canLoadOlder, isLoadingOlder, isWhole, onClose, onLoadOlder, onPick, position, rows }: OwnMessagesSheetProps) => {
    const insets = useSafeAreaInsets();
    const text = ownMessagesText();
    const messages = useMemo(() => ownMessagesOf(rows), [rows]);
    const currentId = position === undefined ? undefined : messages[position - 1]?.id;

    const older = isWhole
        ? undefined
        : (
        <View style={{ paddingHorizontal: 16 }}>
            <Text style={{ color: COLORS.quiet, paddingVertical: 8 }}>{text.olderMissing}</Text>
            {canLoadOlder
                ? (
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ busy: isLoadingOlder, disabled: isLoadingOlder }}
                    disabled={isLoadingOlder}
                    onPress={onLoadOlder}
                    style={{ justifyContent: "center", minHeight: 44 }}
                >
                    <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{isLoadingOlder ? text.looking : text.loadOlder}</Text>
                </Pressable>
                )
                : null}
        </View>
        );

    return (
        <Modal animationType="slide" onRequestClose={onClose} presentationStyle="pageSheet" visible>
            <View
                accessibilityViewIsModal
                style={{ backgroundColor: COLORS.paper, flex: 1, paddingBottom: insets.bottom, paddingLeft: insets.left, paddingRight: insets.right }}
            >
                <View style={{ alignItems: "center", flexDirection: "row", gap: 12, justifyContent: "space-between", padding: 16 }}>
                    <Text accessibilityRole="header" style={{ color: COLORS.ink, flexShrink: 1, fontSize: 20, fontWeight: "700" }}>
                        {text.listTitle}
                    </Text>
                    <Pressable accessibilityRole="button" onPress={onClose} style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44 }}>
                        <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.close}</Text>
                    </Pressable>
                </View>
                <LegendList
                    data={messages}
                    estimatedItemSize={64}
                    extraData={currentId}
                    initialScrollIndex={position === undefined ? undefined : position - 1}
                    keyExtractor={keyOf}
                    ListHeaderComponent={older}
                    maintainVisibleContentPosition
                    renderItem={({ item }) => (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ selected: item.id === currentId }}
                            onPress={() => onPick(item.id)}
                            style={{ borderColor: COLORS.line, borderTopWidth: 1, justifyContent: "center", minHeight: 52, paddingHorizontal: 16, paddingVertical: 10 }}
                        >
                            <Text numberOfLines={2} style={{ color: COLORS.ink, fontWeight: item.id === currentId ? "700" : "400" }}>
                                {item.preview}
                            </Text>
                        </Pressable>
                    )}
                    style={{ flex: 1 }}
                />
            </View>
        </Modal>
    );
};
