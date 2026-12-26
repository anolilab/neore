import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { settleQuietly } from "../offline/quietly";

/** Whether the person asked the system for less motion; read at once and followed. */
export const useIsMotionReduced = (): boolean => {
    const [isReduced, setIsReduced] = useState(false);

    useEffect(() => {
        let isCurrent = true;
        const read = async () => {
            try {
                const value = await AccessibilityInfo.isReduceMotionEnabled();

                if (isCurrent) {
                    setIsReduced(value);
                }
            } catch {
                // An unreadable setting is motion; nothing hangs on it.
            }
        };

        settleQuietly(read());

        const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setIsReduced);

        return () => {
            isCurrent = false;
            subscription.remove();
        };
    }, []);

    return isReduced;
};
