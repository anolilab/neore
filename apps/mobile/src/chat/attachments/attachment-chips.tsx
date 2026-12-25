import { AccessibilityInfo, Pressable, ScrollView, Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";

import type { AttachmentList } from "./attachment-list";
import { attachmentText } from "./attachment-text";
import { useAttachmentList } from "./use-attachment-list";

/** The most the files take of the screen, so the message box stays in view; the rest scrolls. */
const MAX_HEIGHT = 160;

const MEGABYTE = 1024 * 1024;

const sizeOf = (bytes: number): string =>
    `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(Math.max(bytes / MEGABYTE, 0.1))} MB`;

/** The files that go with the message, above its box: each with its size, why it failed if it did, and a way to take it out. */
export const AttachmentChips = ({ attachments }: { attachments: AttachmentList }) => {
    const { isUploading, items } = useAttachmentList(attachments);

    if (items.length === 0) {
        return null;
    }

    const text = attachmentText();

    return (
        <>
        <ScrollView
            accessibilityLabel={text.files}
            contentContainerStyle={{ gap: 8, padding: 12 }}
            keyboardShouldPersistTaps="handled"
            style={{ borderTopColor: COLORS.line, borderTopWidth: 1, flexGrow: 0, maxHeight: MAX_HEIGHT }}
        >
            {items.map((item) => (
                <View key={item.uri} style={{ alignItems: "center", borderColor: COLORS.line, borderRadius: 8, borderWidth: 1, flexDirection: "row", paddingLeft: 10 }}>
                    <View style={{ flex: 1, paddingVertical: 6 }}>
                        <Text ellipsizeMode="middle" numberOfLines={1}>{item.name}</Text>
                        <Text style={{ color: item.failure ? COLORS.error : COLORS.quiet, fontSize: 12 }}>{item.failure ? text[item.failure] : sizeOf(item.size)}</Text>
                    </View>
                    <Pressable
                        accessibilityLabel={fill(text.removeFile, { name: item.name })}
                        accessibilityRole="button"
                        onPress={() => {
                            attachments.remove(item.uri);
                            AccessibilityInfo.announceForAccessibility(fill(text.removed, { name: item.name }));
                        }}
                        style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
                    >
                        <Text>{text.remove}</Text>
                    </Pressable>
                </View>
            ))}
        </ScrollView>
        {isUploading
            ? (
            <Pressable
                accessibilityRole="button"
                onPress={attachments.cancel}
                style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44, paddingHorizontal: 12 }}
            >
                <Text style={{ fontWeight: "600" }}>{text.cancel}</Text>
            </Pressable>
            )
            : null}
        </>
    );
};
