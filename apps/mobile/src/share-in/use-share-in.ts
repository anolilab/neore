import { useRouter, useSegments } from "expo-router";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { AccessibilityInfo, AppState, Linking } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { settleQuietly } from "@/offline/quietly";

import { claimLaunchForShare, collectShares } from "./collect-shares";
import { incomingShares } from "./share-store";
import { shareText } from "./share-text";

/** The account of a sign-in whose stored user could not be read: still not nobody. */
const UNNAMED_ACCOUNT = "unnamed";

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

    const accountRef = useRef(account);

    useEffect(() => {
        accountRef.current = account;
    }, [account]);

    useEffect(() => {
        if (status === "loading") {
            claimLaunchForShare();

            return undefined;
        }

        const collect = () => {
            settleQuietly(collectShares(() => accountRef.current));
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
    }, [status]);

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
