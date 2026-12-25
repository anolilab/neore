import { authenticateAsync, getEnrolledLevelAsync, SecurityLevel } from "expo-local-authentication";
import { allowScreenCaptureAsync, disableAppSwitcherProtectionAsync, enableAppSwitcherProtectionAsync, preventScreenCaptureAsync } from "expo-screen-capture";
import { getItemAsync, setItemAsync } from "expo-secure-store";
import { useSyncExternalStore } from "react";
import { Platform } from "react-native";

import type { AppLockState, AskOutcome } from "./app-lock";
import { createAppLock } from "./app-lock";
import { appLockText } from "./text";

const ask = async (reason: "change" | "unlock"): Promise<AskOutcome> => {
    if (await getEnrolledLevelAsync() === SecurityLevel.NONE) {
        return "noScreenLock";
    }

    const text = appLockText();
    // With the phone's passcode, PIN or pattern as the way around a face or finger that is not recognized.
    const { success } = await authenticateAsync({ cancelLabel: text.cancel, promptMessage: reason === "unlock" ? text.unlockPrompt : text.changePrompt, requireConfirmation: false });

    return success ? "passed" : "failed";
};

/** The app's one lock, its setting kept in expo-secure-store next to the others. */
export const appLock = createAppLock({ ask, store: { getItem: getItemAsync, setItem: setItemAsync } });

export const useAppLock = (): AppLockState => useSyncExternalStore(appLock.subscribe, appLock.get, appLock.get);

/**
 * Keeps the chats out of the picture the app switcher takes, by the system itself: the app's own cover is drawn by JavaScript, which
 * can come too late. Android does it by refusing every picture of the app, screenshots included.
 */
export const hideFromAppSwitcher = async (isHidden: boolean): Promise<void> => {
    if (Platform.OS === "android") {
        await (isHidden ? preventScreenCaptureAsync("app-lock") : allowScreenCaptureAsync("app-lock"));
    } else {
        await (isHidden ? enableAppSwitcherProtectionAsync(1) : disableAppSwitcherProtectionAsync());
    }
};
