import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform, Pressable, Text, View } from "react-native";

import type { SnoozeChoice } from "./thread-actions";

/** What the bar asks for. `snooze` carries its choice; `delete` is confirmed by the screen. */
export type BarAction = { choice: SnoozeChoice; kind: "snooze" } | { kind: "archive" | "delete" | "pin" | "unpin" | "unsnooze" };

interface ThreadSelectionBarProps {
    /** The words of the "Add to collection" button, in the phone's language. */
    addToCollectionLabel?: string;
    count: number;
    /** The actions write to the server, so they follow the write gate: off while offline or checking the connection. */
    disabled: boolean;
    onAction: (action: BarAction) => void;
    /** Opens the collection picker; absent while the person cannot write, which hides the button. */
    onAddToCollection?: () => void;
    onCancel: () => void;
    onSelectAll: () => void;
    /** Why the actions are off; read out with them. */
    reason: string | undefined;
}

const SNOOZE_CHOICES: ReadonlyArray<{ choice: SnoozeChoice; label: string }> = [
    { choice: "hour", label: "1 hour" },
    { choice: "tomorrow", label: "Tomorrow" },
    { choice: "nextWeek", label: "Next week" },
];

const BarButton = ({ disabled, expanded, label, onPress }: { disabled: boolean; expanded?: boolean; label: string; onPress: () => void }) => (
    <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled, expanded }}
        disabled={disabled}
        onPress={onPress}
        style={{ justifyContent: "center", minHeight: 44, minWidth: 44, opacity: disabled ? 0.5 : 1, paddingHorizontal: 12 }}
    >
        <Text>{label}</Text>
    </Pressable>
);

const countLabel = (count: number): string => {
    if (count === 1) {
        return "1 chat selected";
    }

    return `${String(count)} chats selected`;
};

/** The actions for the chats picked in the list. */
export const ThreadSelectionBar = ({ addToCollectionLabel, count, disabled, onAction, onAddToCollection, onCancel, onSelectAll, reason }: ThreadSelectionBarProps) => {
    const [isChoosingSnooze, setIsChoosingSnooze] = useState(false);

    // Android reads the live region below; iOS has no such prop, so VoiceOver is told each new count.
    useEffect(() => {
        if (Platform.OS === "ios") {
            AccessibilityInfo.announceForAccessibility(countLabel(count));
        }
    }, [count]);

    return (
        <View accessibilityRole="toolbar" style={{ padding: 8 }}>
            <Text accessibilityLiveRegion="polite" style={{ fontWeight: "600", padding: 8 }}>
                {countLabel(count)}
            </Text>
            {reason ? <Text style={{ fontSize: 12, paddingHorizontal: 8 }}>{reason}</Text> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                <BarButton disabled={disabled} label="Pin" onPress={() => onAction({ kind: "pin" })} />
                <BarButton disabled={disabled} label="Unpin" onPress={() => onAction({ kind: "unpin" })} />
                <BarButton disabled={disabled} expanded={isChoosingSnooze && !disabled} label="Snooze" onPress={() => setIsChoosingSnooze(!isChoosingSnooze)} />
                <BarButton disabled={disabled} label="Wake" onPress={() => onAction({ kind: "unsnooze" })} />
                <BarButton disabled={disabled} label="Archive" onPress={() => onAction({ kind: "archive" })} />
                {onAddToCollection && addToCollectionLabel ? <BarButton disabled={disabled} label={addToCollectionLabel} onPress={onAddToCollection} /> : null}
                <BarButton disabled={disabled} label="Delete" onPress={() => onAction({ kind: "delete" })} />
            </View>
            {isChoosingSnooze && !disabled
                ? (
                <View accessibilityLabel="Snooze until" style={{ flexDirection: "row", flexWrap: "wrap" }}>
                    {SNOOZE_CHOICES.map(({ choice, label }) => (
                        <BarButton
                            disabled={false}
                            key={choice}
                            label={label}
                            onPress={() => {
                                setIsChoosingSnooze(false);
                                onAction({ choice, kind: "snooze" });
                            }}
                        />
                    ))}
                </View>
                )
                : null}
            <View style={{ flexDirection: "row" }}>
                <BarButton disabled={false} label="Select all" onPress={onSelectAll} />
                <BarButton disabled={false} label="Cancel" onPress={onCancel} />
            </View>
        </View>
    );
};
