import { Pressable, Text, View } from "react-native";

import { COLORS } from "@/lib/colors";

import type { AttachmentText } from "./attachment-text";
import type { FileSource } from "./pick-files";

export interface AttachControl {
    isDisabled: boolean;
    onPick: (source: FileSource) => void;
}

const SOURCES: ReadonlyArray<{ label: "chooseFiles" | "choosePhotos" | "takePhoto"; source: FileSource }> = [
    { label: "takePhoto", source: "camera" },
    { label: "choosePhotos", source: "photos" },
    { label: "chooseFiles", source: "files" },
];

/** Opens and closes the choice of where a file comes from. */
export const AttachButton = ({ hint, isDisabled, isOpen, onPress, text }: { hint: string | undefined; isDisabled: boolean; isOpen: boolean; onPress: () => void; text: AttachmentText }) => (
    <Pressable
        accessibilityHint={hint}
        accessibilityLabel={text.attach}
        accessibilityRole="button"
        accessibilityState={{ disabled: isDisabled, expanded: isOpen }}
        disabled={isDisabled}
        onPress={onPress}
        style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, opacity: isDisabled ? 0.5 : 1 }}
    >
        <Text maxFontSizeMultiplier={1.3} style={{ fontSize: 24 }}>{isOpen ? "×" : "+"}</Text>
    </Pressable>
);

/** Where a file for the message comes from. In the screen, not a sheet over it: iOS opens no picker while a sheet is closing. */
export const AttachMenu = ({ onPick, text }: { onPick: (source: FileSource) => void; text: AttachmentText }) => (
    <View style={{ borderTopColor: COLORS.line, borderTopWidth: 1, flexDirection: "row", flexWrap: "wrap", gap: 8, paddingHorizontal: 12, paddingTop: 8 }}>
        {SOURCES.map(({ label, source }) => (
            <Pressable
                accessibilityRole="button"
                key={source}
                onPress={() => onPick(source)}
                style={{ borderColor: COLORS.edge, borderRadius: 8, borderWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}
            >
                <Text>{text[label]}</Text>
            </Pressable>
        ))}
    </View>
);
