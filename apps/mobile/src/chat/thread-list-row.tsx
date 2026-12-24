import { Link } from "expo-router";
import type { ReactNode } from "react";
import { Pressable, Text } from "react-native";

/** An action a screen reader offers on the row, for what others do by swiping it. */
export interface RowAction {
    label: string;
    name: string;
    onPress: () => void;
}

const NO_ACTIONS: ReadonlyArray<RowAction> = [];

interface ThreadListRowProps {
    actions?: ReadonlyArray<RowAction>;
    /** The row's status line, if it has one. */
    children?: ReactNode;
    href: `/chat/${string}`;
    /** A snoozed chat inside a collection: shown dimmed. */
    isDimmed?: boolean;
    /** A chat inside a collection's section: set in from the header. */
    isIndented?: boolean;
    isSelected: boolean;
    /** Whether the list is in selection mode: a press picks the row, where otherwise it opens the chat. */
    isSelecting: boolean;
    onToggle: () => void;
    title: string;
}

/** A chat in the list: opens the chat, or in selection mode picks it. A long press, or the "Select" action, starts selecting. */
export const ThreadListRow = ({ actions = NO_ACTIONS, children, href, isDimmed = false, isIndented = false, isSelected, isSelecting, onToggle, title }: ThreadListRowProps) => {
    const spacing = { opacity: isDimmed ? 0.5 : 1, padding: 16, paddingLeft: isIndented ? 32 : 16 };

    if (isSelecting) {
        return (
            <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: isSelected }}
                onPress={onToggle}
                style={{ ...spacing, backgroundColor: isSelected ? "rgba(128, 128, 128, 0.2)" : undefined }}
            >
                <Text numberOfLines={1}>{`${isSelected ? "☑" : "☐"} ${title}`}</Text>
                {children}
            </Pressable>
        );
    }

    return (
        <Link asChild href={href}>
            <Pressable
                accessibilityActions={[
                    { label: "Select", name: "select" },
                    ...actions.map(({ label, name }) => {
                        return { label, name };
                    }),
                ]}
                accessibilityRole="link"
                onAccessibilityAction={({ nativeEvent: { actionName } }) => (actions.find(({ name }) => name === actionName)?.onPress ?? onToggle)()}
                onLongPress={onToggle}
                style={spacing}
            >
                <Text numberOfLines={1}>{title}</Text>
                {children}
            </Pressable>
        </Link>
    );
};
