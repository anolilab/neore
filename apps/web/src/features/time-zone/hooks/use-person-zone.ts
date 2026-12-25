import { useUpdateUserSettings, useUserSettings } from "@/features/auth/hooks/use-user-settings";

import { browserTimeZone, isKnownTimeZone } from "../lib/zones";

/**
 * The person's own time zone: the saved one, else the browser's. `ensureSaved` stores the browser's for a person who has none saved,
 * which a schedule that follows their zone needs; the form names that zone before they choose it.
 */
export const usePersonZone = (): { ensureSaved: () => Promise<void>; zone: string } => {
    const { data: settings } = useUserSettings();
    const { mutateAsync } = useUpdateUserSettings();
    const saved = settings?.timezone;
    const isSaved = !!saved && isKnownTimeZone(saved);
    const zone = isSaved ? saved : browserTimeZone();

    return {
        ensureSaved: async () => {
            if (settings !== undefined && !isSaved) {
                await mutateAsync({ timezone: zone });
            }
        },
        zone,
    };
};
