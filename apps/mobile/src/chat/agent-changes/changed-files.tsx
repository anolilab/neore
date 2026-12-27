import { useState } from "react";
import { Pressable, Text, View } from "react-native";

import { fill } from "../collections/text";
import type { AgentChanges } from "./agent-patches";
import { useChangesColors } from "./colors";
import { agentChangesText } from "./text";

/** Files listed before "Show all files": a turn can change 200. */
const FIRST_FILES = 5;

/** The files a turn on the person's computer changed, under its reply. Each opens its diff. */
export const ChangedFiles = ({ changes, onOpen }: { changes: AgentChanges; onOpen: (changes: AgentChanges, path: string) => void }) => {
    const text = agentChangesText();
    const colors = useChangesColors();
    const [showsAll, setShowsAll] = useState(false);
    const { files } = changes;
    const shown = showsAll ? files : files.slice(0, FIRST_FILES);

    return (
        <View style={{ backgroundColor: colors.surface, borderColor: colors.border, borderRadius: 8, borderWidth: 1, marginTop: 8 }}>
            <Text accessibilityRole="header" style={{ color: colors.text, fontWeight: "600", padding: 12 }}>
                {fill(text.filesChanged, { count: files.length })}
            </Text>
            {shown.map(({ added, path, removed }) => (
                <Pressable
                    accessibilityLabel={`${path}. ${fill(text.lineCounts, { added, removed })}`}
                    accessibilityRole="button"
                    key={path}
                    onPress={() => onOpen(changes, path)}
                    style={{ borderColor: colors.border, borderTopWidth: 1, gap: 2, justifyContent: "center", minHeight: 44, paddingHorizontal: 12, paddingVertical: 8 }}
                >
                    <Text style={{ color: colors.text }}>{path}</Text>
                    <Text style={{ color: colors.muted, fontSize: 12 }}>{`+${String(added)} −${String(removed)}`}</Text>
                </Pressable>
            ))}
            {shown.length < files.length && (
                <Pressable
                    accessibilityRole="button"
                    onPress={() => setShowsAll(true)}
                    style={{ borderColor: colors.border, borderTopWidth: 1, justifyContent: "center", minHeight: 44, paddingHorizontal: 12 }}
                >
                    <Text style={{ color: colors.text, fontWeight: "600" }}>{fill(text.showAll, { count: files.length })}</Text>
                </Pressable>
            )}
        </View>
    );
};
