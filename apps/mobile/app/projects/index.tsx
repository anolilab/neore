import { Link } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, Text, TextInput, View } from "react-native";

import { withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { createProject, isWriteBlocked, writeErrorMessage } from "@/projects/projects-api";
import { useProjects } from "@/projects/use-projects";

import { COLORS } from "../../src/lib/colors";

const ProjectsScreen = () => {
    const { error: loadError, rows } = useProjects();
    const { isOffline } = useOffline();
    // Off while offline and while the first token mint is out: the write carries the token and would be refused without one.
    const createControl = useWriteControl("create");
    const [name, setName] = useState("");
    const [creating, setCreating] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const create = async () => {
        if (isWriteBlocked({ busy: creating, offline: createControl.disabled })) {
            return;
        }

        setCreating(true);
        setError(null);

        const attempt = async () => {
            try {
                const created = await createProject(getClient(), name);

                setName("");
                // The live list delivers the row itself; this tells a screen reader the tap did something.
                AccessibilityInfo.announceForAccessibility(`Project ${created.title} created`);
            } catch (error_: unknown) {
                const message = writeErrorMessage(error_);

                setError(message);
                AccessibilityInfo.announceForAccessibility(message);
            }
        };

        // `withFinally`, not `try … finally`: the React Compiler skips a component that holds a `finally`.
        await withFinally(attempt, () => {
            setCreating(false);
        });
    };

    const blocked = isWriteBlocked({ busy: creating, offline: createControl.disabled });
    const shownError = error ?? loadError;

    return (
        <FlatList
            data={rows ?? []}
            keyExtractor={(project) => project.id}
            ListEmptyComponent={(
<>
{rows === undefined && !shownError ? <Text accessibilityRole="progressbar" style={{ padding: 16 }}>Loading projects...</Text> : null}
{rows === undefined ? null : <Text style={{ padding: 16 }}>No projects yet.</Text>}
</>
)}
            ListHeaderComponent={(
                <View style={{ gap: 8, padding: 16 }}>
                    <Text style={{ fontWeight: "600" }}>New project</Text>
                    <TextInput
                        accessibilityLabel="Project name"
                        editable={!blocked}
                        onChangeText={setName}
                        onSubmitEditing={create}
                        placeholder="Project name"
                        returnKeyType="done"
                        style={{ borderColor: COLORS.edge, borderRadius: 10, borderWidth: 1, padding: 10 }}
                        value={name}
                    />
                    <Pressable
                        accessibilityLabel="Create project"
                        accessibilityRole="button"
                        accessibilityState={{ busy: creating, disabled: blocked }}
                        disabled={blocked}
                        onPress={create}
                        style={{ opacity: blocked ? 0.5 : 1, padding: 12 }}
                    >
                        <Text style={{ fontWeight: "600" }}>{creating ? "Creating..." : "Create project"}</Text>
                    </Pressable>
                    {isOffline
                        ? <Text accessibilityRole="alert">You are offline. Creating a project needs a connection.</Text>
                        : null}
                    {!isOffline && createControl.reason ? <Text accessibilityRole="alert">{createControl.reason}</Text> : null}
                    {shownError
                        ? <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{shownError}</Text>
                        : null}
                </View>
            )}
            renderItem={({ item }) => (
                <Link asChild href={`/projects/${item.id}`}>
                    <Pressable accessibilityLabel={`Open project ${item.title}`} accessibilityRole="link" style={{ padding: 16 }}>
                        <Text numberOfLines={1} style={{ fontWeight: "600" }}>{item.title}</Text>
                        {item.description ? <Text numberOfLines={2}>{item.description}</Text> : null}
                    </Pressable>
                </Link>
            )}
        />
    );
};

export default ProjectsScreen;
