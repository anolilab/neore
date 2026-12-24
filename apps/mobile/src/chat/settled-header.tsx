import { Pressable, Text } from "react-native";

import { fill } from "./collections/text";

interface SettledHeaderProps {
    count: number;
    isCollapsed: boolean;
    onToggle: () => void;
    /** "Settled: {count}" in the phone's language. */
    text: string;
}

/** The row above the chats that settled: how many there are. A press shows or folds them; there is nothing else to do with it. */
export const SettledHeader = ({ count, isCollapsed, onToggle, text }: SettledHeaderProps) => {
    const line = fill(text, { count: String(count) });

    return (
        <Pressable
            accessibilityLabel={line}
            accessibilityRole="button"
            accessibilityState={{ expanded: !isCollapsed }}
            onPress={onToggle}
            style={{ alignItems: "center", flexDirection: "row", gap: 8, minHeight: 44, padding: 16 }}
        >
            <Text style={{ fontWeight: "600" }}>{line}</Text>
            <Text>{isCollapsed ? "▸" : "▾"}</Text>
        </Pressable>
    );
};
