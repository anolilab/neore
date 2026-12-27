import { useEffect } from "react";
import { AccessibilityInfo, Platform } from "react-native";

/**
 * Says `message` aloud when it changes. iOS ignores live-region props, so this is what a VoiceOver user hears; Android reads the live region itself, and an
 * announcement as well would be heard twice.
 */
export const useAnnounced = (message: string): void => {
    useEffect(() => {
        if (message !== "" && Platform.OS === "ios") {
            AccessibilityInfo.announceForAccessibility(message);
        }
    }, [message]);
};
