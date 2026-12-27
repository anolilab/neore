import { Text, View } from "react-native";

import { fill } from "@/chat/collections/text";
import { COLORS } from "@/lib/colors";
import { CODE_FONT } from "@/pull-requests/styles";

import { Action } from "./controls";
import { hostCommitText } from "./text";
import { useAnnounced } from "./use-announced";
import type { FilesState } from "./use-changed-files";

/** The files this chat changed, which the commit will name: being read, could not be read, or listed. */
export const FilesSection = ({ files, onReread }: { files: FilesState; onReread: () => void }) => {
    const text = hostCommitText();

    // The wait is not announced (it is how the sheet opens); what could not be read is.
    useAnnounced(files.kind === "failed" ? text.readFailed : "");

    if (files.kind === "reading") {
        return <Text accessibilityLiveRegion="polite">{text.reading}</Text>;
    }

    if (files.kind === "failed") {
        return (
            <View style={{ gap: 8 }}>
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error }}>
                    {text.readFailed}
                </Text>
                <Action label={text.readAgain} onPress={onReread} />
            </View>
        );
    }

    return (
        <View style={{ gap: 4 }}>
            <Text style={{ color: COLORS.ink, fontWeight: "600" }}>{files.paths.length === 0 ? text.filesNone : fill(text.filesCount, { count: files.paths.length })}</Text>
            {files.olderUnread ? <Text style={{ color: COLORS.quiet, fontSize: 13 }}>{text.olderUnread}</Text> : null}
            {files.paths.map((path) => (
                <Text key={path} selectable style={{ color: COLORS.quiet, fontFamily: CODE_FONT, fontSize: 13 }}>
                    {path}
                </Text>
            ))}
        </View>
    );
};
