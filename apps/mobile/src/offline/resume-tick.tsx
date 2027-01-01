import { useIsFocused } from "expo-router";
import { createContext, use, useState } from "react";

/** Moves once each time the app comes back to the front or the network changes (`OfflineProvider`). A separate context: `refreshTick` feeds every screen in the stack. */
export const ResumeContext = createContext(0);

/**
 * A number that moves once per return, for the screen on top only. A screen under another keeps the number it last saw in front
 * and catches up when it is shown again, so nothing out of sight reads. A screen opened after a return starts at the current number.
 */
export const useResumeTick = (): number => {
    const latest = use(ResumeContext);
    const isFocused = useIsFocused();
    const [seen, setSeen] = useState(latest);

    if (isFocused && seen !== latest) {
        setSeen(latest);
    }

    return seen;
};
