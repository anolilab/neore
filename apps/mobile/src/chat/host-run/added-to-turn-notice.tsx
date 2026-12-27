import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import type { AddNotice } from "./add-to-turn";
import { noticeText } from "./add-to-turn";
import type { HostRunText } from "./text";

const BUTTON = { justifyContent: "center", minHeight: 44, paddingHorizontal: 12 } as const;

/**
 * What became of the last words added to the turn, above the message box: the sender is told what the agent did, or why the add did not go in (and can dismiss
 * that), and words the computer never took are offered back (the person puts them in the box; nothing merges them by itself).
 */
export const AddedToTurnNotice = ({
    notice,
    onDismissNotice,
    onDismissReturned,
    onPutBack,
    returned,
    text,
}: {
    notice: AddNotice | undefined;
    onDismissNotice: () => void;
    onDismissReturned: () => void;
    onPutBack: () => void;
    returned: { reason: string; words: string } | undefined;
    text: HostRunText;
}) => {
    if (notice === undefined && returned === undefined) {
        return null;
    }

    return (
        <View style={{ gap: 6, paddingHorizontal: 16, paddingVertical: 6 }}>
            {notice === undefined
                ? null
                : (
                <View style={{ alignItems: "center", flexDirection: "row", gap: 8 }}>
                    <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.5} style={{ color: COLORS.ink, flex: 1, fontSize: 13 }}>
                        {noticeText(notice, text)}
                    </Text>
                    <Pressable accessibilityRole="button" onPress={onDismissNotice} style={BUTTON}>
                        <Text style={{ color: COLORS.quiet }}>{text.dismiss}</Text>
                    </Pressable>
                </View>
                )}
            {returned === undefined
                ? null
                : (
                <View accessibilityRole="alert" style={{ gap: 6 }}>
                    <Text maxFontSizeMultiplier={1.5} style={{ color: COLORS.ink, fontSize: 13, fontWeight: "600" }}>
                        {returned.reason}
                    </Text>
                    <Text maxFontSizeMultiplier={1.5} numberOfLines={6} style={{ color: COLORS.ink, fontSize: 13 }}>
                        {returned.words}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 8 }}>
                        <Pressable accessibilityRole="button" onPress={onPutBack} style={BUTTON}>
                            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.putBack}</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" onPress={onDismissReturned} style={BUTTON}>
                            <Text style={{ color: COLORS.quiet }}>{text.dismiss}</Text>
                        </Pressable>
                    </View>
                </View>
                )}
        </View>
    );
};
