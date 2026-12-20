import { Pressable, Text, View } from "react-native";

import type { CollectionRow } from "@/offline/types";

import { dotColor, headerLine } from "./header-line";
import type { CollectionSummary } from "./status";
import type { CollectionText } from "./text";

interface CollectionHeaderProps {
    collection: CollectionRow;
    isCollapsed: boolean;
    /** Opens the collection's menu; absent when the person cannot write (offline), which also takes the long press away. */
    onOpenMenu: (() => void) | undefined;
    onToggle: () => void;
    summary: CollectionSummary;
    text: CollectionText;
}

/** A collection's row: its colour, name, how many chats it shows and its most urgent state. A press folds it, a long press opens its menu. */
export const CollectionHeader = ({ collection, isCollapsed, onOpenMenu, onToggle, summary, text }: CollectionHeaderProps) => {
    const line = headerLine(summary, text);

    return (
        <Pressable
            accessibilityActions={onOpenMenu ? [{ label: text.editCollection, name: "menu" }] : undefined}
            accessibilityHint={onOpenMenu ? text.menuHint : undefined}
            accessibilityLabel={`${collection.name}, ${line}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: !isCollapsed }}
            onAccessibilityAction={onOpenMenu}
            onLongPress={onOpenMenu}
            onPress={onToggle}
            style={{ minHeight: 44, padding: 16 }}
        >
            <View style={{ alignItems: "center", flexDirection: "row", gap: 8 }}>
                <View style={{ backgroundColor: dotColor(collection.color), borderRadius: 5, height: 10, width: 10 }} />
                <Text numberOfLines={1} style={{ fontWeight: "600" }}>
                    {collection.name}
                </Text>
                <Text>{isCollapsed ? "▸" : "▾"}</Text>
            </View>
            <Text style={{ fontSize: 12 }}>{line}</Text>
        </Pressable>
    );
};
