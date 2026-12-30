import { LegendList } from "@legendapp/list/react-native";
import { memo, useMemo } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { COLORS } from "@/lib/colors";

import type { ShownRow } from "../chunk-batcher";
import type { OwnRow } from "./own-messages";
import { ownRowsOf, previewOf } from "./own-messages";
import { ownMessagesText } from "./text";

const keyOf = ({ id }: OwnRow): string => id;

/** Memoised on the row's identity, as the chat's own rows are: a streamed chunk changes none of these. */
const OwnMessage = memo(({ isCurrent, onPick, row }: { isCurrent: boolean; onPick: (id: string) => void; row: OwnRow }) => (
    <Pressable
        accessibilityRole="button"
        accessibilityState={{ selected: isCurrent }}
        onPress={() => onPick(row.id)}
        style={{ borderColor: COLORS.line, borderTopWidth: 1, justifyContent: "center", minHeight: 52, paddingHorizontal: 16, paddingVertical: 10 }}
    >
        <Text numberOfLines={2} style={{ color: COLORS.ink, fontWeight: isCurrent ? "700" : "400" }}>
            {previewOf(row)}
        </Text>
    </Pressable>
));

OwnMessage.displayName = "OwnMessage";

interface OwnMessagesSheetProps {
    canLoadOlder: boolean;
    /** The message being read. */
    currentId: string | undefined;
    isLoadingOlder: boolean;
    /** Whether the list holds all of the chat's: it says so when not. */
    isWhole: boolean;
    onClose: () => void;
    onLoadOlder: () => void;
    onPick: (id: string) => void;
    rows: ReadonlyArray<ShownRow>;
}

/** The person's own messages in this chat, oldest first, as loaded. It holds nothing of its own: rows that leave the chat leave it too. */
export const OwnMessagesSheet = ({ canLoadOlder, currentId, isLoadingOlder, isWhole, onClose, onLoadOlder, onPick, rows }: OwnMessagesSheetProps) => {
    const insets = useSafeAreaInsets();
    const text = ownMessagesText();
    const messages = useMemo(() => ownRowsOf(rows), [rows]);
    const currentIndex = messages.findIndex(({ id }) => id === currentId);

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
                    initialScrollIndex={currentIndex === -1 ? undefined : currentIndex}
                    keyExtractor={keyOf}
                    ListHeaderComponent={older}
                    maintainVisibleContentPosition
                    renderItem={({ item }) => <OwnMessage isCurrent={item.id === currentId} onPick={onPick} row={item} />}
                    style={{ flex: 1 }}
                />
            </View>
        </Modal>
    );
};
