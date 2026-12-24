import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { threadText } from "@/chat/thread-text";
import { COLORS } from "@/lib/colors";
import { withCatch } from "@/lib/guarded";

import type { SwipeActions, SwipeChoice, SwipeSide } from "./swipe-setting";
import { SWIPE_CHOICES } from "./swipe-setting";

interface SwipeSettingsProps {
    actions: SwipeActions;
    /** Stores a choice; rejects when it could not be stored, and the old one is back. */
    onChange: (side: SwipeSide, choice: SwipeChoice) => Promise<void>;
}

const SAVE_FAILED_MESSAGE = "Your choice could not be saved. Try again.";

/** What each swipe of a chat in the list does. */
export const SwipeSettings = ({ actions, onChange }: SwipeSettingsProps) => {
    const text = threadText();
    const [failure, setFailure] = useState<string>();
    const sides: ReadonlyArray<{ label: string; side: SwipeSide }> = [
        { label: text.swipeRight, side: "right" },
        { label: text.swipeLeft, side: "left" },
    ];
    const choose = async (side: SwipeSide, choice: SwipeChoice) => {
        setFailure(undefined);
        await withCatch(
            async () => await onChange(side, choice),
            () => setFailure(SAVE_FAILED_MESSAGE),
        );
    };

    return (
        <View style={{ gap: 8 }}>
            <Text accessibilityRole="header" style={{ fontWeight: "600" }}>
                {text.swipeTitle}
            </Text>
            <Text style={{ fontSize: 13 }}>{text.swipeBody}</Text>
            {sides.map(({ label, side }) => (
                <View accessibilityLabel={label} accessibilityRole="radiogroup" key={side}>
                    <Text>{label}</Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
                        {SWIPE_CHOICES.map((choice) => {
                            const isChosen = actions[side] === choice;

                            return (
                                <Pressable
                                    accessibilityLabel={`${label}: ${text[choice]}`}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: isChosen }}
                                    key={choice}
                                    onPress={() => choose(side, choice)}
                                    style={{ justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
                                >
                                    <Text style={{ fontWeight: isChosen ? "600" : "400" }}>{`${isChosen ? "◉" : "○"} ${text[choice]}`}</Text>
                                </Pressable>
                            );
                        })}
                    </View>
                </View>
            ))}
            {failure === undefined
                ? null
                : (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error, fontSize: 13 }}>
                    {failure}
                </Text>
                )}
        </View>
    );
};
