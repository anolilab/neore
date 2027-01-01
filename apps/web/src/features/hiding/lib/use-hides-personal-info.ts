import { useUserPreferences } from "@/features/layout/hooks/use-ui-state";

import { useHiding } from "./hiding";

/** Whether the person's own name, address and picture stay out of the page: by the account's setting, or while the screen is shared. */
export const useHidesPersonalInfo = (): boolean => {
    const { hidePersonalInfo } = useUserPreferences();
    const isHiding = useHiding();

    return hidePersonalInfo || isHiding;
};
