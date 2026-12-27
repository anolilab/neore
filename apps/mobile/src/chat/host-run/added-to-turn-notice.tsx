import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import type { AddNotice } from "./add-to-turn";
import { noticeText } from "./add-to-turn";
import type { HostRunText } from "./text";

/**
 * What became of the last words added to the turn, above the message box: the sender is told what the agent did, or why the add did not go in, and words the
 * computer never took are offered back (the person puts them in the box; nothing merges them by itself).
 */
export const AddedToTurnNotice = ({
    givenBack,
    notice,
    onDismiss,
    onPutBack,
    text,
}: {
    givenBack: string | undefined;
    notice: AddNotice | undefined;
    onDismiss: () => void;
    onPutBack: () => void;
    text: HostRunText;
}) => {
    if (notice === undefined && givenBack === undefined) {
        return null;
    }

    return (
        <View style={{ gap: 6, paddingHorizontal: 16, paddingVertical: 6 }}>
            {notice === undefined
                ? null
                : (
                <Text accessibilityLiveRegion="polite" maxFontSizeMultiplier={1.5} style={{ color: COLORS.ink, fontSize: 13 }}>
                    {noticeText(notice, text)}
                </Text>
                )}
            {givenBack === undefined
                ? null
                : (
                <View accessibilityRole="alert" style={{ gap: 6 }}>
                    <Text maxFontSizeMultiplier={1.5} style={{ color: COLORS.ink, fontSize: 13, fontWeight: "600" }}>
                        {text.notTaken}
                    </Text>
                    <Text maxFontSizeMultiplier={1.5} numberOfLines={6} style={{ color: COLORS.ink, fontSize: 13 }}>
                        {givenBack}
                    </Text>
                    <View style={{ flexDirection: "row", gap: 8 }}>
                        <Pressable accessibilityRole="button" onPress={onPutBack} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}>
                            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{text.putBack}</Text>
                        </Pressable>
                        <Pressable accessibilityRole="button" onPress={onDismiss} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}>
                            <Text style={{ color: COLORS.quiet }}>{text.dismiss}</Text>
                        </Pressable>
                    </View>
                </View>
                )}
        </View>
    );
};
