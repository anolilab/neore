import type { ReactNode } from "react";
import { useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import type { ShownRow } from "../chunk-batcher";
import { shouldShowScrollToLatest } from "../scroll-to-latest";
import type { MessageJump } from "./message-jump";
import { OwnMessagesSheet } from "./own-messages-sheet";
import { counterText, ownMessagesText, placeText } from "./text";

interface ControlProps {
    children: ReactNode;
    hint?: string;
    isBusy?: boolean;
    isDisabled?: boolean;
    isWide?: boolean;
    label: string;
    onPress: () => void;
}

const Control = ({ children, hint, isBusy = false, isDisabled = false, isWide = false, label, onPress }: ControlProps) => (
    <Pressable
        accessibilityHint={hint}
        accessibilityLabel={label}
        accessibilityRole="button"
        accessibilityState={{ busy: isBusy, disabled: isDisabled }}
        disabled={isDisabled}
        onPress={onPress}
        style={{
            alignItems: "center",
            flexShrink: isWide ? 1 : 0,
            justifyContent: "center",
            minHeight: 44,
            minWidth: 44,
            opacity: isDisabled ? 0.35 : 1,
            paddingHorizontal: isWide ? 12 : 0,
        }}
    >
        {children}
    </Pressable>
);

/** An arrow keeps to its 44 points however large the text is: the control's name says what it does. */
const Arrow = ({ glyph }: { glyph: string }) => (
    <Text maxFontSizeMultiplier={1.4} style={{ color: COLORS.ink, fontSize: 20, fontWeight: "600" }}>
        {glyph}
    </Text>
);

interface JumpControlsProps {
    /** Whether older messages can be read. */
    canLoadOlder: boolean;
    /** Whether the list is high enough to have the controls over it. */
    hasRoom: boolean;
    isAtEnd: boolean;
    isLoadingOlder: boolean;
    /** A reply is being written, here or on a computer. */
    isStreaming: boolean;
    /** The reply to a message sent from this screen is being written: the button says so. */
    isWorking: boolean;
    jump: MessageJump;
    onLoadOlder: () => void;
    onToEnd: () => void;
    rows: ReadonlyArray<ShownRow>;
}

/**
 * Over the end of the list while it is scrolled up: to the person's own message before and after, where they are, and to the end. A chat
 * with none of their messages has the button to the end alone, and so has a reply that is written while its end is on screen.
 */
export const JumpControls = ({ canLoadOlder, hasRoom, isAtEnd, isLoadingOlder, isStreaming, isWorking, jump, onLoadOlder, onToEnd, rows }: JumpControlsProps) => {
    const state = useSyncExternalStore(jump.subscribe, jump.getState);
    const [isListOpen, setIsListOpen] = useState(false);
    const text = ownMessagesText();
    const latestLabel = isWorking ? text.workingLabel : text.toLatestLabel;
    const hasRow = !isAtEnd && state.total > 0;

    if (!hasRoom || (!hasRow && !isListOpen && !shouldShowScrollToLatest({ isScrolledToEnd: isAtEnd, isStreaming }))) {
        return null;
    }

    return (
        <View pointerEvents="box-none" style={{ alignItems: "center", bottom: 12, left: 12, position: "absolute", right: 12 }}>
            <View
                style={{
                    backgroundColor: COLORS.paper,
                    borderColor: COLORS.line,
                    borderRadius: 23,
                    borderWidth: 1,
                    flexDirection: "row",
                    maxWidth: "100%",
                }}
            >
                {hasRow
                    ? (
                    <>
                        <Control isDisabled={!state.canGoUp} label={text.previous} onPress={() => settleQuietly(jump.move("previous"))}>
                            <Arrow glyph="↑" />
                        </Control>
                        <Control isDisabled={!state.canGoDown} label={text.next} onPress={() => settleQuietly(jump.move("next"))}>
                            <Arrow glyph="↓" />
                        </Control>
                        <Control hint={text.counterHint} isBusy={state.isLooking} isWide label={placeText(state, text)} onPress={() => setIsListOpen(true)}>
                            <Text maxFontSizeMultiplier={2} numberOfLines={1} style={{ color: COLORS.ink, fontVariant: ["tabular-nums"], fontWeight: "600" }}>
                                {state.isLooking ? "…" : counterText(state, text)}
                            </Text>
                        </Control>
                        <Control label={latestLabel} onPress={onToEnd}>
                            <View style={{ alignItems: "center", borderBottomWidth: 2, borderColor: COLORS.ink }}>
                                <Arrow glyph="↓" />
                            </View>
                        </Control>
                    </>
                    )
                    : (
                    <Control isWide label={latestLabel} onPress={onToEnd}>
                        <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{isWorking ? text.working : text.toLatest}</Text>
                    </Control>
                    )}
            </View>
            {isListOpen && state.total > 0
                ? (
                <OwnMessagesSheet
                    canLoadOlder={canLoadOlder}
                    currentId={state.currentId}
                    isLoadingOlder={isLoadingOlder}
                    isWhole={state.isWhole}
                    onClose={() => setIsListOpen(false)}
                    onLoadOlder={onLoadOlder}
                    onPick={(id) => {
                        setIsListOpen(false);
                        settleQuietly(jump.go(id));
                    }}
                    rows={rows}
                />
                )
                : null}
        </View>
    );
};
