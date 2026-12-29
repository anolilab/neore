import { Link, Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { AccessibilityInfo, FlatList, Pressable, Text } from "react-native";

import { computersText } from "@/computers/text";
import { withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { isWriteBlocked, startProjectThread, writeErrorMessage } from "@/projects/projects-api";
import { skillChoiceText } from "@/projects/tool-choice/skill-choice";
import { toolChoiceText } from "@/projects/tool-choice/text";
import { useProject, useProjectConfirm, useProjectThreads } from "@/projects/use-projects";

import { COLORS } from "../../src/lib/colors";

const ProjectScreen = () => {
    const { projectId } = useLocalSearchParams<{ projectId: string }>();
    const router = useRouter();
    const { error: projectError, rows: projectRows } = useProject(projectId);
    const { error: loadError, rows: threads } = useProjectThreads(projectId);
    const confirm = useProjectConfirm(projectId, projectRows);
    const { isOffline } = useOffline();
    // Off while offline and while the first token mint is out: the write carries the token and would be refused without one.
    const startControl = useWriteControl("start");
    const [starting, setStarting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    // Read by id: the list is capped at 100 and empty until it answers, and the server prefers the model sent here over the project's own.
    const project = projectRows?.[0];

    const startThread = async () => {
        if (!project || confirm.gone || isWriteBlocked({ busy: starting, offline: startControl.disabled })) {
            return;
        }

        setStarting(true);
        setError(null);

        const attempt = async () => {
            try {
                const threadId = await startProjectThread(getClient(), { defaultModel: project.defaultModel, id: projectId });

                router.push(`/chat/${threadId}`);
            } catch (error_: unknown) {
                const message = writeErrorMessage(error_);

                setError(message);
                AccessibilityInfo.announceForAccessibility(message);
            }
        };

        // `withFinally`, not `try … finally`: the React Compiler skips a component that holds a `finally`.
        await withFinally(attempt, () => {
            setStarting(false);
        });
    };

    const blocked = isWriteBlocked({ busy: starting, offline: startControl.disabled }) || !project || confirm.gone;
    const isUnavailable = confirm.gone || projectRows?.length === 0;
    const shownError = error ?? projectError ?? confirm.refusal ?? (isUnavailable ? "This project is not available." : undefined) ?? loadError;

    return (
        <>
            <Stack.Screen options={{ title: project?.title ?? "Project" }} />
            <FlatList
                data={threads ?? []}
                keyExtractor={(thread) => thread.id}
                ListEmptyComponent={(
<>
{threads === undefined && !shownError ? <Text accessibilityRole="progressbar" style={{ padding: 16 }}>Loading chats...</Text> : null}
{threads === undefined ? null : <Text style={{ padding: 16 }}>No chats in this project yet.</Text>}
</>
)}
                ListHeaderComponent={(
                    <>
                        <Pressable
                            accessibilityLabel="New chat in this project"
                            accessibilityRole="button"
                            accessibilityState={{ busy: starting, disabled: blocked }}
                            disabled={blocked}
                            onPress={startThread}
                            style={{ opacity: blocked ? 0.5 : 1, padding: 16 }}
                        >
                            <Text style={{ fontWeight: "600" }}>{starting ? "Starting..." : "New chat in this project"}</Text>
                        </Pressable>
                        <Link asChild href={`/computers?projectId=${projectId}`}>
                            <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                                <Text style={{ fontWeight: "600" }}>{computersText().entry}</Text>
                            </Pressable>
                        </Link>
                        <Link asChild href={`/projects/tools/${projectId}`}>
                            <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                                <Text style={{ fontWeight: "600" }}>{toolChoiceText().entry}</Text>
                            </Pressable>
                        </Link>
                        <Link asChild href={`/projects/skills/${projectId}`}>
                            <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                                <Text style={{ fontWeight: "600" }}>{skillChoiceText().entry}</Text>
                            </Pressable>
                        </Link>
                        {isOffline ? <Text accessibilityRole="alert" style={{ paddingHorizontal: 16 }}>You are offline. Starting a chat needs a connection.</Text> : null}
                        {!isOffline && startControl.reason ? <Text accessibilityRole="alert" style={{ paddingHorizontal: 16 }}>{startControl.reason}</Text> : null}
                        {shownError ? <Text accessibilityRole="alert" style={{ color: COLORS.error, padding: 16 }}>{shownError}</Text> : null}
                    </>
                )}
                renderItem={({ item }) => (
                    <Link asChild href={`/chat/${item.id}`}>
                        <Pressable accessibilityLabel={`Open chat ${item.title}`} accessibilityRole="link" style={{ padding: 16 }}>
                            <Text numberOfLines={1}>{item.title}</Text>
                        </Pressable>
                    </Link>
                )}
            />
        </>
    );
};

export default ProjectScreen;
