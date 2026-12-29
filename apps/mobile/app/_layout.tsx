import "@/lib/crash-boot";
import "@/lib/splash-boot";

import { Link, Stack, useRouter, useSegments } from "expo-router";
import { hideAsync } from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useEffect, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";

import { AppLockGate } from "@/app-lock/app-lock-gate";
import { AuthProvider } from "@/auth/auth-context";
import { useAuth } from "@/auth/auth-state";
import { agentChangesText } from "@/chat/agent-changes/text";
import { canClaimLaunchReopen } from "@/chat/launch-reopen";
import { searchText } from "@/chat/search/text";
import { computersText } from "@/computers/text";
import { loadConfig } from "@/lib/config";
import { organizationClearanceFlag, revocationFlag } from "@/lib/crash-report-revocation";
import { crashReportStore } from "@/lib/crash-report-store";
import { applyStoredCrashReportChoice, holdCrashReports, startCrashReporting } from "@/lib/crash-reporting";
import { installMarker } from "@/lib/install-marker";
import { getClient } from "@/lib/lunora";
import { readTelemetryOff } from "@/lib/organization-telemetry";
import { createPostHogClient } from "@/lib/posthog-client";
import { canHideSplash, listReady } from "@/lib/splash-gate";
import { routeAfterSignIn } from "@/notifications/pending-tap";
import { usePhonePush } from "@/notifications/use-phone-push";
import { OfflineProvider } from "@/offline/offline-provider";
import { settleQuietly } from "@/offline/quietly";
import { pullRequestText } from "@/pull-requests/text";
import { useShareIn } from "@/share-in/use-share-in";

/** The splash stays up at most this long: a session that is still not known by then shows the app anyway. */
const SPLASH_MAX_MS = 2000;

/** Hiding twice, or after a failed prevent, is harmless. */
const hideSplash = (): void => settleQuietly(hideAsync());

/** Hides the splash once the first screen can paint (`canHideSplash`), or after {@link SPLASH_MAX_MS} whatever it is. */
const SplashGate = () => {
    const { status } = useAuth();
    const segments = useSegments();
    const first: string | undefined = segments[0];
    const isOnList = first === undefined || first === "index";
    const isListReady = useSyncExternalStore(listReady.subscribe, listReady.isReady);

    useEffect(() => {
        const timer = setTimeout(hideSplash, SPLASH_MAX_MS);

        return () => clearTimeout(timer);
    }, []);

    useEffect(() => {
        if (canHideSplash({ isListReady, isOnList, status })) {
            hideSplash();
        }
    }, [isListReady, isOnList, status]);

    return null;
};

/** Holds crash reports back while an organization of the signed-in person has telemetry off; asked again with each new token. */
const useOrganizationTelemetry = (): void => {
    const { hasToken, status, tokenSerial } = useAuth();

    useEffect(() => {
        if (!loadConfig().posthog) {
            return undefined;
        }

        if (status === "signed-out") {
            settleQuietly(holdCrashReports(crashReportStore, false));

            return undefined;
        }

        if (!hasToken) {
            return undefined;
        }

        let isActive = true;

        const refresh = async () => {
            const isOff = await readTelemetryOff(getClient());

            if (isActive && isOff !== undefined) {
                await holdCrashReports(crashReportStore, isOff);
            }
        };

        settleQuietly(refresh());

        return () => {
            isActive = false;
        };
    }, [hasToken, status, tokenSerial]);
};

/** Starts crash reporting when the build has a PostHog key, and applies the stored choice. */
const CrashReportingStartup = () => {
    useEffect(() => {
        const { posthog } = loadConfig();

        if (!posthog) {
            return;
        }

        startCrashReporting(() => createPostHogClient(posthog), revocationFlag, organizationClearanceFlag);
        applyStoredCrashReportChoice(crashReportStore, installMarker);
    }, []);

    // After the start above: a launch reads the recorded clearance first, then the server's answer replaces it.
    useOrganizationTelemetry();

    return null;
};

/** Sends a signed-out user to the sign-in screen and a signed-in one away from it. */
const SignInGate = () => {
    const { status } = useAuth();
    const router = useRouter();
    const segments = useSegments();
    const isOnSignIn = segments[0] === "sign-in";
    // Settings is open without a sign-in: a saved crash-report choice stays in force after sign-out, so it must stay reachable.
    const isOnSettings = segments[0] === "settings";

    usePhonePush();
    useShareIn();

    useEffect(() => {
        if (status === "signed-out" && !isOnSignIn && !isOnSettings) {
            router.replace("/sign-in");
        }

        if (status === "signed-in" && isOnSignIn) {
            router.replace(routeAfterSignIn());
        }
    }, [isOnSettings, isOnSignIn, router, status]);

    // The launch's reopen goes to the first signed-in screen that is not the chat list (which takes it itself) and not the
    // sign-in screen (which leads to the list). Any other screen opened first, such as a chat from a link, takes it, so the
    // list cannot open the saved chat long after the launch.
    useEffect(() => {
        const first: string | undefined = segments[0];
        const isListOrSignIn = first === undefined || first === "index" || isOnSignIn;

        if (status === "signed-in" && !isListOrSignIn) {
            canClaimLaunchReopen();
        }
    }, [isOnSignIn, segments, status]);

    return (
        <Stack>
            <Stack.Screen
                name="index"
                options={{
                    headerRight: () => (
                        <Link asChild href="/settings">
                            <Pressable accessibilityRole="link" style={{ justifyContent: "center", minHeight: 44, minWidth: 44 }}>
                                <Text>Settings</Text>
                            </Pressable>
                        </Link>
                    ),
                    title: "Chats",
                }}
            />
            <Stack.Screen name="search" options={{ title: searchText().title }} />
            <Stack.Screen name="settings" options={{ title: "Settings" }} />
            <Stack.Screen name="sign-in" options={{ title: "Sign in" }} />
            <Stack.Screen name="chat/[threadId]" options={{ title: "Chat" }} />
            <Stack.Screen name="agent-changes" options={{ title: agentChangesText().title }} />
            <Stack.Screen name="browser/[threadId]" options={{ title: "Browser" }} />
            <Stack.Screen name="computers" options={{ title: computersText().title }} />
            <Stack.Screen name="projects/index" options={{ title: "Projects" }} />
            <Stack.Screen name="projects/[projectId]" options={{ title: "Project" }} />
            <Stack.Screen name="projects/skills/[projectId]" options={{ title: "Skills" }} />
            <Stack.Screen name="projects/tools/[projectId]" options={{ title: "Servers and apps" }} />
            <Stack.Screen name="skills/index" options={{ title: "Skills" }} />
            <Stack.Screen name="pull-requests/index" options={{ title: pullRequestText().title }} />
            <Stack.Screen name="pull-requests/[...address]" options={{ title: pullRequestText().pullRequest }} />
        </Stack>
    );
};

const RootLayout = () => {
    let configError: string | null = null;

    try {
        loadConfig();
    } catch (error) {
        configError = error instanceof Error ? error.message : "Configuration is missing.";
    }

    if (configError) {
        hideSplash();

        return (
            <View style={{ alignItems: "center", flex: 1, justifyContent: "center", padding: 24 }}>
                <Text accessibilityRole="alert">{configError}</Text>
            </View>
        );
    }

    return (
        // The chat list's swipes need this view above them.
        <GestureHandlerRootView style={{ flex: 1 }}>
        <AuthProvider>
            {/* eslint-disable-next-line react/style-prop-object -- expo-status-bar takes "auto" as a string, not a style object */}
            <StatusBar style="auto" />
            <CrashReportingStartup />
            <AppLockGate>
                <SplashGate />
                <OfflineProvider>
                    <SignInGate />
                </OfflineProvider>
            </AppLockGate>
        </AuthProvider>
        </GestureHandlerRootView>
    );
};

export default RootLayout;
