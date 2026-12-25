import { useLingui } from "@lingui/react/macro";

import type { ResearchDepth } from "@/features/chat/core/stores/model-store";

export const DEPTH_ORDER: ResearchDepth[] = ["speed", "balanced", "thorough"];

/** The depth labels, as the search control shows them. */
export const useResearchDepthLabels = (): Record<ResearchDepth, string> => {
    const { t } = useLingui();

    return {
        balanced: t`Balanced`,
        speed: t`Speed`,
        thorough: t`Thorough`,
    };
};

/** What each depth does, for the menu it is picked in. */
export const useResearchDepthDescriptions = (): Record<ResearchDepth, string> => {
    const { t } = useLingui();

    return {
        balanced: t`Standard search depth`,
        speed: t`Quick lookup, fewer queries`,
        thorough: t`Deep research, many queries`,
    };
};
