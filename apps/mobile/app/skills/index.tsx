import { FlatList, Switch, Text, View } from "react-native";

import { useOffline } from "@/offline/offline-context";
import { useSkills } from "@/skills/use-skills";

import { COLORS } from "../../src/lib/colors";

/** Every skill of this account with a switch: on means the chat pipeline shows it to the model. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function SkillsScreen() {
    const { actionError, disabledReason, error, pendingIds, rows, toggle } = useSkills();
    const { isOffline } = useOffline();

    return (
        <FlatList
            data={rows ?? []}
            keyExtractor={(skill) => skill.id}
            ListEmptyComponent={(
                <>
                    {rows === undefined && isOffline ? <Text accessibilityRole="alert" style={{ padding: 16 }}>You are offline. Skills need a connection.</Text> : null}
                    {rows === undefined && !error && !isOffline ? <Text accessibilityRole="progressbar" style={{ padding: 16 }}>Loading skills...</Text> : null}
                    {rows === undefined ? null : <Text style={{ padding: 16 }}>No skills yet. Create one in the web app.</Text>}
                </>
            )}
            ListHeaderComponent={(
                <>
                    {error ? <Text accessibilityRole="alert" style={{ color: COLORS.error, padding: 16 }}>{error}</Text> : null}
                    {actionError ? <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ color: COLORS.error, padding: 16 }}>{actionError}</Text> : null}
                    {disabledReason ? <Text style={{ padding: 16 }}>{disabledReason}</Text> : null}
                </>
            )}
            renderItem={({ item }) => (
                <View style={{ alignItems: "center", flexDirection: "row", gap: 12, padding: 16 }}>
                    <View style={{ flex: 1, gap: 4 }}>
                        <Text style={{ fontWeight: "600" }}>{item.name}</Text>
                        <Text>{item.description}</Text>
                    </View>
                    <Switch
                        accessibilityHint={disabledReason}
                        accessibilityLabel={`Skill ${item.name}`}
                        accessibilityRole="switch"
                        accessibilityState={{ busy: pendingIds.has(item.id), checked: item.isEnabled, disabled: disabledReason !== undefined || pendingIds.has(item.id) }}
                        disabled={disabledReason !== undefined || pendingIds.has(item.id)}
                        onValueChange={(next) => toggle(item, next)}
                        value={item.isEnabled}
                    />
                </View>
            )}
        />
    );
}
