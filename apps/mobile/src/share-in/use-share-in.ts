import { useRouter, useSegments } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { AccessibilityInfo, Alert, AppState, Linking } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { canClaimLaunchReopen } from "@/chat/launch-reopen";

import { incomingShares } from "./incoming-shares";
import { sharedTextOf } from "./received-text";
import { takeSharedPayloads } from "./share-source";
import { shareText } from "./share-text";

/** The account of a sign-in whose stored user could not be read: still not nobody. */
const UNNAMED_ACCOUNT = "unnamed";

/** Takes the share the system holds for the app, if there is one, for the account signed in now. */
const collectShare = (account: string | undefined): void => {
    const payloads = takeSharedPayloads();

    if (payloads.length === 0) {
        return;
    }

    const text = sharedTextOf(payloads);

    if (text === undefined) {
        Alert.alert(shareText().unsupported);

        return;
    }

    // A launch by a share opens the share's chat, not the last chat over it.
    canClaimLaunchReopen();
    incomingShares.add(text, account);
};

/**
 * Opens what another app shared in a new chat's message box, once each; nothing is sent. Runs above every screen. While
 * nobody is signed in the share waits in memory, and the sign-in screen's own navigation goes first.
 */
export const useShareIn = (): void => {
    const { status, user } = useAuth();
    const router = useRouter();
    const segments = useSegments();
    const isOnSignIn = segments[0] === "sign-in";
    const account = status === "signed-in" ? user?.id ?? UNNAMED_ACCOUNT : undefined;
    const isWaiting = useSyncExternalStore(incomingShares.subscribe, incomingShares.waits, incomingShares.waits);

    useEffect(() => {
        const collect = () => {
            collectShare(account);
        };

        collect();

        // The link comes with every share; coming to the front also finds one whose link was lost.
        const link = Linking.addEventListener("url", collect);
        const appState = AppState.addEventListener("change", (state) => {
            if (state === "active") {
                collect();
            }
        });

        return () => {
            link.remove();
            appState.remove();
        };
    }, [account]);

    useEffect(() => {
        if (status === "signed-out") {
            incomingShares.endAccount();
        }
    }, [status]);

    useEffect(() => {
        if (account === undefined || isOnSignIn || !isWaiting) {
            return;
        }

        const ids = incomingShares.open(account);

        for (const id of ids) {
            router.push(`/chat/new?share=${id}`);
        }

        if (ids.length > 0) {
            AccessibilityInfo.announceForAccessibility(shareText().opened);
        }
    }, [account, isOnSignIn, isWaiting, router]);
};
