import type { ReactNode } from "react";
import { useRef } from "react";
import { Text, View } from "react-native";
import type { SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import Swipeable, { SwipeDirection } from "react-native-gesture-handler/ReanimatedSwipeable";

import { COLORS } from "@/lib/colors";

import type { ThreadText } from "../thread-text";
import type { SwipeActions, SwipeChoice, SwipeSide } from "./swipe-setting";

/** How far a row must be dragged before letting go acts, in points: past an accidental drag while scrolling. */
const SWIPE_THRESHOLD = 96;

const COLOURS: Record<Exclude<SwipeChoice, "none">, string> = { archive: COLORS.ink, delete: COLORS.error, snooze: COLORS.quiet };

/** What the row uncovers while it is dragged. A screen reader has the row's own actions instead (`ThreadListRow`). */
const Uncovered = ({ choice, label, side }: { choice: Exclude<SwipeChoice, "none">; label: string; side: SwipeSide }) => (
    <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ alignItems: side === "left" ? "flex-end" : "flex-start", backgroundColor: COLOURS[choice], flex: 1, justifyContent: "center", paddingHorizontal: 20 }}
    >
        <Text style={{ color: COLORS.paper, fontWeight: "600" }}>{label}</Text>
    </View>
);

interface SwipeRowProps {
    actions: SwipeActions;
    children: ReactNode;
    /** False while the list is selecting or cannot write: the row stays where it is. */
    isEnabled: boolean;
    /** Whether the chat is snoozed: the snooze swipe wakes it. */
    isSnoozed: boolean;
    onSwipe: (choice: Exclude<SwipeChoice, "none">) => void;
    text: ThreadText;
}

/** A chat's row that acts on a swipe to either side. The row closes again at once: what the action did is shown by the list. */
export const SwipeRow = ({ actions, children, isEnabled, isSnoozed, onSwipe, text }: SwipeRowProps) => {
    const row = useRef<SwipeableMethods>(null);
    const uncover = (side: SwipeSide) => {
        const choice = actions[side];

        if (choice === "none") {
            return undefined;
        }

        return () => <Uncovered choice={choice} label={choice === "snooze" && isSnoozed ? text.wake : text[choice]} side={side} />;
    };

    return (
        <Swipeable
            enabled={isEnabled}
            friction={1.5}
            leftThreshold={SWIPE_THRESHOLD}
            onSwipeableOpen={(direction) => {
                const choice = actions[direction === SwipeDirection.LEFT ? "left" : "right"];

                row.current?.close();

                if (choice !== "none") {
                    onSwipe(choice);
                }
            }}
            overshootLeft={false}
            overshootRight={false}
            ref={row}
            renderLeftActions={uncover("right")}
            renderRightActions={uncover("left")}
            rightThreshold={SWIPE_THRESHOLD}
        >
            {children}
        </Swipeable>
    );
};
