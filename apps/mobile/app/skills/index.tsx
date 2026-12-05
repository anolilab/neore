import { FlatList, Text, View } from "react-native";

import { useOffline } from "@/offline/offline-context";
import { skillRowKey } from "@/skills/skills-api";
import { useEnabledSkills } from "@/skills/use-skills";

/** Read-only: the skills switched on for this account, as the chat pipeline shows them to the model. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function SkillsScreen() {
    const { error, rows } = useEnabledSkills();
    const { isOffline } = useOffline();

    return (
        <FlatList
            data={rows ?? []}
            keyExtractor={skillRowKey}
            ListEmptyComponent={(
                <>
                    {rows === undefined && isOffline ? <Text accessibilityRole="alert" style={{ padding: 16 }}>You are offline. Skills need a connection.</Text> : null}
                    {rows === undefined && !error && !isOffline ? <Text accessibilityRole="progressbar" style={{ padding: 16 }}>Loading skills...</Text> : null}
                    {rows === undefined ? null : <Text style={{ padding: 16 }}>No skills are switched on.</Text>}
                </>
            )}
            ListHeaderComponent={(
                <>
                    {error ? <Text accessibilityRole="alert" style={{ color: "#b00020", padding: 16 }}>{error}</Text> : null}
                </>
            )}
            renderItem={({ item }) => (
                <View accessibilityLabel={`Skill ${item.name}`} style={{ gap: 4, padding: 16 }}>
                    <Text style={{ fontWeight: "600" }}>{item.name}</Text>
                    <Text>{item.description}</Text>
                </View>
            )}
        />
    );
}
