import { Pressable, ScrollView, Switch, Text, View } from "react-native";

import { COLORS } from "../../lib/colors";
import type { ChoiceSource } from "./api";
import { TOOL_CHOICE } from "./api";
import { isOptionOn } from "./catalog";
import { useToolChoice } from "./use-tool-choice";

/**
 * Which MCP servers and connected apps the chats of this project use: the signed-in person's own choice, saved as it changes, in a
 * shared project too (no one else sees it). "Every server" is no choice, and a server added later joins it; "Only the ones I switch on"
 * names servers by address or slug, and one added later stays out until it is switched on. It only narrows. A server sharing its
 * address with another is shown with the reason and cannot be switched on: a key cannot name one of two. With `source` the same screen
 * chooses the project's skills (`skill-choice.ts`).
 */
export const ToolChoiceView = ({ projectId, source = TOOL_CHOICE }: { projectId: string; source?: ChoiceSource }) => {
    const text = source.text();
    const choice = useToolChoice(projectId, source);

    if (choice.status === "loading") {
        return <Text accessibilityRole="progressbar" style={{ padding: 16 }}>{text.loading}</Text>;
    }

    if (choice.status === "error") {
        return (
            <View accessibilityRole="alert" style={{ gap: 8, padding: 16 }}>
                <Text style={{ color: COLORS.error }}>{text.loadFailed}</Text>
                <Pressable accessibilityRole="button" onPress={choice.retry} style={{ alignItems: "center", justifyContent: "center", minHeight: 44, minWidth: 44 }}>
                    <Text style={{ fontWeight: "600" }}>{text.retry}</Text>
                </Pressable>
            </View>
        );
    }

    const isOnly = choice.shown !== undefined;
    const failureText = { full: text.full, other: text.saveFailed, rate_limited: text.rateLimited };

    return (
        <ScrollView contentContainerStyle={{ gap: 12, padding: 16 }}>
            <Text style={{ color: COLORS.quiet }}>{text.description}</Text>
            <View accessibilityRole="radiogroup" style={{ gap: 4 }}>
                {([["all", text.all, !isOnly], ["only", text.only, isOnly]] as const).map(([mode, label, isSelected]) => (
                    <Pressable
                        accessibilityRole="radio"
                        accessibilityState={{ checked: isSelected, disabled: choice.isBlocked }}
                        disabled={choice.isBlocked}
                        key={mode}
                        onPress={() => choice.changeMode(mode)}
                        style={{ flexDirection: "row", gap: 8, minHeight: 44, opacity: choice.isBlocked ? 0.5 : 1 }}
                    >
                        <Text>{isSelected ? "◉" : "○"}</Text>
                        <Text style={{ flex: 1 }}>{label}</Text>
                    </Pressable>
                ))}
            </View>
            {choice.reason ? <Text accessibilityRole="alert" style={{ color: COLORS.quiet, fontSize: 12 }}>{choice.reason}</Text> : null}
            {isOnly && choice.options.length === 0 ? <Text style={{ color: COLORS.quiet }}>{text.nothingToChoose}</Text> : null}
            {isOnly
                ? choice.options.map((option) => (
                    <View key={option.key} style={{ gap: 2 }}>
                        <View style={{ alignItems: "center", flexDirection: "row", gap: 8, justifyContent: "space-between", minHeight: 44 }}>
                            <Text style={{ flex: 1 }}>{option.name}</Text>
                            <Switch
                                accessibilityLabel={option.name}
                                disabled={choice.isBlocked || option.isShared}
                                onValueChange={(isOn) => choice.toggle(option.key, isOn)}
                                value={isOptionOn(choice.shown, option)}
                            />
                        </View>
                        {option.isShared ? <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{text.shared}</Text> : null}
                        {option.isOff ? <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{text.off}</Text> : null}
                    </View>
                ))
                : null}
            {isOnly && choice.options.length > 0 ? <Text style={{ color: COLORS.quiet, fontSize: 12 }}>{text.laterNote}</Text> : null}
            {choice.failure ? <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{failureText[choice.failure]}</Text> : null}
        </ScrollView>
    );
};
