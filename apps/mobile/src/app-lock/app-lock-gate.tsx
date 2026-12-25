import { hideAsync } from "expo-splash-screen";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { AppState, BackHandler, Keyboard, Modal, Platform, Pressable, Text, View } from "react-native";
import { FullWindowOverlay } from "react-native-screens";

import { useAuth } from "@/auth/auth-state";
import { COLORS } from "@/lib/colors";
import { settleQuietly } from "@/offline/quietly";

import { appLock, hideFromAppSwitcher, useAppLock } from "./phone-lock";
import type { AppLockText } from "./text";
import { appLockText } from "./text";

/** As long as the splash waits elsewhere for a session that is not known (`app/_layout.tsx`). */
const SPLASH_MAX_MS = 2000;

const hideSplash = (): void => settleQuietly(hideAsync());

/** Over the whole app, open sheets included: its own window on iOS, a full-screen dialog on Android. */
const WindowCover = ({ children }: { children: ReactNode }) => {
    if (Platform.OS === "ios") {
        return <FullWindowOverlay unstable_accessibilityContainerViewIsModal>{children}</FullWindowOverlay>;
    }

    return (
        // Back leaves the app: there is nothing to go back to in front of the lock.
        <Modal animationType="none" onRequestClose={() => BackHandler.exitApp()} statusBarTranslucent visible>
            {children}
        </Modal>
    );
};

const LockScreen = ({ isAsking, onSignOut, onUnlock, text }: { isAsking: boolean; onSignOut: () => void; onUnlock: () => void; text: AppLockText }) => (
    <View style={{ alignItems: "center", gap: 16, padding: 24 }}>
        <Text accessibilityRole="header" style={{ color: COLORS.ink, fontSize: 20, fontWeight: "600" }}>
            {text.locked}
        </Text>
        <Pressable
            accessibilityRole="button"
            accessibilityState={{ busy: isAsking, disabled: isAsking }}
            disabled={isAsking}
            onPress={onUnlock}
            style={{ backgroundColor: COLORS.ink, borderRadius: 10, justifyContent: "center", minHeight: 44, minWidth: 160, opacity: isAsking ? 0.5 : 1, paddingHorizontal: 16 }}
        >
            <Text style={{ color: COLORS.paper, fontWeight: "600", textAlign: "center" }}>{text.unlock}</Text>
        </Pressable>
        {/* The way out for someone the phone no longer knows: it takes the saved chats off the phone. */}
        <Pressable accessibilityHint={text.signOutHint} accessibilityRole="button" disabled={isAsking} onPress={onSignOut} style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 16 }}>
            <Text style={{ color: COLORS.quiet }}>{text.signOut}</Text>
        </Pressable>
    </View>
);

/**
 * Keeps the app behind its lock. At a launch nothing of it is built until it is open for the first time, so no saved chat is read or
 * drawn. After that it stays as it is behind the cover, drafts and all. Nobody signed in: there is nothing to keep, and no lock.
 */
export const AppLockGate = ({ children }: { children: ReactNode }) => {
    const { signOut, status: authStatus } = useAuth();
    const { isAsking, isCovered, setting, status } = useAppLock();
    const isSignedOut = authStatus === "signed-out";
    const isOpen = isSignedOut || status === "open";
    const isLocked = status === "locked" && !isSignedOut;
    const isHidden = isLocked || (isCovered && !isSignedOut);
    const isLockOn = setting?.isOn === true;
    const [hasOpened, setHasOpened] = useState(false);

    if (isOpen && !hasOpened) {
        setHasOpened(true);
    }

    useEffect(() => {
        // A launch by a push is behind everything.
        settleQuietly(appLock.moved(AppState.currentState ?? "active"));
        settleQuietly(appLock.load());

        const subscription = AppState.addEventListener("change", (next) => settleQuietly(appLock.moved(next)));

        return () => {
            subscription.remove();
        };
    }, []);

    useEffect(() => {
        if (isSignedOut) {
            appLock.open();
        }
    }, [isSignedOut, status]);

    const isLaunchLocked = isLocked && !hasOpened;

    // The launch's own prompt, once it is known that somebody is signed in. A launch in the background (a push) has nobody to ask:
    // the app asks as it comes to the front. The splash waits for the chat list, which is not built yet, so it is taken down here.
    useEffect(() => {
        if (!isLaunchLocked) {
            return undefined;
        }

        if (authStatus === "signed-in") {
            hideSplash();
            settleQuietly(appLock.askIfOwed());

            return undefined;
        }

        // The sign-in is not known without a connection: the lock is shown anyway, with its button.
        const timer = setTimeout(hideSplash, SPLASH_MAX_MS);

        return () => {
            clearTimeout(timer);
        };
    }, [authStatus, isLaunchLocked]);

    useEffect(() => {
        if (isHidden) {
            Keyboard.dismiss();
        }
    }, [isHidden]);

    useEffect(() => {
        if (!isLockOn) {
            return undefined;
        }

        settleQuietly(hideFromAppSwitcher(true));

        return () => settleQuietly(hideFromAppSwitcher(false));
    }, [isLockOn]);

    return (
        <>
            {hasOpened
                ? (
                <View accessibilityElementsHidden={isHidden} importantForAccessibility={isHidden ? "no-hide-descendants" : "auto"} style={{ flex: 1 }}>
                    {children}
                </View>
                )
                : null}
            {isHidden
                ? (
                <WindowCover>
                    <View style={{ backgroundColor: COLORS.paper, flex: 1, justifyContent: "center" }}>
                        {isLocked
                            ? <LockScreen isAsking={isAsking} onSignOut={() => settleQuietly(signOut())} onUnlock={() => settleQuietly(appLock.unlock())} text={appLockText()} />
                            : null}
                    </View>
                </WindowCover>
                )
                : null}
        </>
    );
};
