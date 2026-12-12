import { Link } from "expo-router";
import type { ReactNode } from "react";
import { Pressable, Text } from "react-native";

interface ThreadListRowProps {
    /** The row's status line, if it has one. */
    children?: ReactNode;
    href: `/chat/${string}`;
    isSelected: boolean;
    /** Whether the list is in selection mode: a press picks the row, where otherwise it opens the chat. */
    isSelecting: boolean;
    onToggle: () => void;
    title: string;
}

/** A chat in the list: opens the chat, or in selection mode picks it. A long press, or the "Select" action, starts selecting. */
export const ThreadListRow = ({ children, href, isSelected, isSelecting, onToggle, title }: ThreadListRowProps) => {
    if (isSelecting) {
        return (
            <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: isSelected }}
                onPress={onToggle}
                style={{ backgroundColor: isSelected ? "rgba(128, 128, 128, 0.2)" : undefined, padding: 16 }}
            >
                <Text numberOfLines={1}>{`${isSelected ? "☑" : "☐"} ${title}`}</Text>
                {children}
            </Pressable>
        );
    }

    return (
        <Link asChild href={href}>
            <Pressable
                accessibilityActions={[{ label: "Select", name: "select" }]}
                accessibilityRole="link"
                onAccessibilityAction={onToggle}
                onLongPress={onToggle}
                style={{ padding: 16 }}
            >
                <Text numberOfLines={1}>{title}</Text>
                {children}
            </Pressable>
        </Link>
    );
};
