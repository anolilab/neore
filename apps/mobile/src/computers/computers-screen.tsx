import { Link, Stack, useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { useEffect, useState, useSyncExternalStore } from "react";
import { AccessibilityInfo, Pressable, ScrollView, Text, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { fill } from "@/chat/collections/text";
import { useIsAppActive } from "@/chat/use-app-active";
import { COLORS } from "@/lib/colors";
import { isAgentSignInRelayOn } from "@/lib/config";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { isDefiniteRefusal } from "@/notifications/host-permission-answer";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";
import { writeErrorMessage } from "@/projects/projects-api";

import type { StartResult } from "./agent-starts";
import { agentStarts } from "./agent-starts";
import type { Computer, StartChoice } from "./api";
import { readComputers, startableComputers, startAgent } from "./api";
import { signInText } from "./sign-in/text";
import type { ComputersText } from "./text";
import { computersText } from "./text";

/** A computer counts as online for 75 s after its heartbeat, so the list is read well within that. */
const REFRESH_MS = 15_000;

interface Read {
    at: number;
    computers: Computer[];
}

/** Why no chat opened. A start that may have gone through is never told as failed. */
const failureWords = (result: StartResult<unknown>, text: ComputersText): string => {
    if (result.kind === "answered") {
        return text.startFailed;
    }

    if (!result.isUnconfirmed) {
        return `${text.startFailed} ${writeErrorMessage(result.error)}`;
    }

    return isDefiniteRefusal(result.error) ? `${text.unconfirmed} ${writeErrorMessage(result.error)}` : text.unconfirmed;
};

/** The computers and the agents approved on them; a press starts one and opens its chat. `projectId` files the chat under a project. */
export const ComputersScreen = () => {
    const { projectId } = useLocalSearchParams<{ projectId?: string }>();
    const navigation = useNavigation();
    const router = useRouter();
    const { hasToken, status } = useAuth();
    const { refreshTick, reportRead } = useOffline();
    const startControl = useWriteControl("start");
    const isAppActive = useIsAppActive();
    const [read, setRead] = useState<Read>();
    const [hasFailed, setHasFailed] = useState(false);
    const [error, setError] = useState<string>();
    const startingKey = useSyncExternalStore(agentStarts.subscribe, agentStarts.startingKey);
    const text = computersText();
    const canRead = status === "signed-in" && hasToken && isAppActive;

    useEffect(() => {
        if (!canRead) {
            return undefined;
        }

        let isActive = true;
        const refresh = async () => {
            const at = Date.now();
            const computers = await withCatch(
                async () => await readComputers(getClient()),
                () => undefined,
            );

            if (!isActive) {
                return;
            }

            setHasFailed(computers === undefined);

            if (computers !== undefined) {
                setRead({ at, computers });
                reportRead("succeeded");
            }
        };
        const timer = setInterval(refresh, REFRESH_MS);

        refresh();

        return () => {
            isActive = false;
            clearInterval(timer);
        };
    }, [canRead, refreshTick, reportRead]);

    const start = async (choice: StartChoice) => {
        const result = await agentStarts.run(choice.key, async (clientId) => {
            setError(undefined);
            AccessibilityInfo.announceForAccessibility(text.starting);

            return await startAgent(getClient(), choice, clientId);
        });

        if (result === undefined) {
            return;
        }

        if (result.kind === "answered" && result.value !== undefined) {
            // Another screen opened meanwhile, by an alert for one, stays: the new chat is in the list.
            if (navigation.isFocused()) {
                router.replace(`/chat/${result.value}`);
            }

            return;
        }

        const failure = failureWords(result, text);

        setError(failure);

        if (navigation.isFocused()) {
            AccessibilityInfo.announceForAccessibility(failure);
        }
    };
    const press = (choice: StartChoice) => {
        if (!startControl.disabled) {
            settleQuietly(start(choice));
        }
    };

    const { computers, hasOnline } = startableComputers(read?.computers ?? [], { now: read?.at ?? 0, projectId });
    const isBlocked = startControl.disabled || startingKey !== undefined;
    let notice: string | undefined;

    if (read === undefined) {
        notice = hasFailed ? text.failed : text.loading;
    } else if (computers.length === 0) {
        notice = hasOnline ? text.noAgent : text.noComputer;
    }

    return (
        <ScrollView contentContainerStyle={{ gap: 16, padding: 16 }}>
            <Stack.Screen options={{ title: text.title }} />
            {error === undefined ? null : <Text accessibilityRole="alert" style={{ color: COLORS.error }}>{error}</Text>}
            {startControl.reason === undefined ? null : <Text style={{ fontSize: 12 }}>{startControl.reason}</Text>}
            {notice === undefined ? null : <Text accessibilityLiveRegion="polite">{notice}</Text>}
            {isAgentSignInRelayOn()
                ? (
                <Link asChild href="/computer-sign-in">
                    <Pressable accessibilityRole="link" style={{ justifyContent: "center", minHeight: 44 }}>
                        <Text style={{ fontWeight: "600" }}>{signInText().entry}</Text>
                    </Pressable>
                </Link>
                )
                : null}
            {computers.map((computer) => (
                <View key={computer.id}>
                    <Text accessibilityRole="header" style={{ fontWeight: "600" }}>
                        {computer.name}
                    </Text>
                    {computer.isOutdated ? <Text style={{ fontSize: 12 }}>{text.update}</Text> : null}
                    {computer.choices.length === 0 ? <Text style={{ fontSize: 12 }}>{text.noProject}</Text> : null}
                    {computer.choices.map((choice) => {
                        const isDisabled = isBlocked || computer.isOutdated;

                        return (
                            <Pressable
                                accessibilityRole="button"
                                accessibilityState={{ busy: startingKey === choice.key, disabled: isDisabled }}
                                disabled={isDisabled}
                                key={choice.key}
                                onPress={() => press(choice)}
                                style={{ justifyContent: "center", minHeight: 44, opacity: isDisabled ? 0.5 : 1, paddingVertical: 8 }}
                            >
                                <Text>{startingKey === choice.key ? text.starting : fill(text.start, { agent: choice.agentLabel, folder: choice.folderLabel })}</Text>
                                {choice.project.title === undefined ? null : <Text style={{ fontSize: 12 }}>{fill(text.inProject, { project: choice.project.title })}</Text>}
                            </Pressable>
                        );
                    })}
                </View>
            ))}
        </ScrollView>
    );
};
