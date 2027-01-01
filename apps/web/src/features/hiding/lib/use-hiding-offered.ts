import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import { useHiding } from "./hiding";

const HIDING_FLAG = "hide-while-sharing";

/** Whether the switch is shown: with the `hide-while-sharing` flag, always in development, and wherever hiding is on already. */
export const useHidingOffered = (): boolean => {
    const flag = useFeatureFlagEnabled(HIDING_FLAG);
    const isOn = useHiding();

    return import.meta.env.DEV || isOn || flag === true;
};
