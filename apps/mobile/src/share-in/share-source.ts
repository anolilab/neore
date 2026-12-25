import type { SharePayload } from "expo-sharing";
import { clearSharedPayloads, getSharedPayloads } from "expo-sharing";

/**
 * Takes what another app shared out of expo-sharing, which keeps a share until it is told to forget it: iOS across
 * launches. So a share is read once, and coming back to the app finds nothing.
 */
export const takeSharedPayloads = (): SharePayload[] => {
    try {
        const payloads = getSharedPayloads();

        if (payloads.length > 0) {
            clearSharedPayloads();
        }

        return payloads;
    } catch (error) {
        // eslint-disable-next-line no-console -- no logger in the app; a share that cannot be read must not be silent
        console.warn("Could not read what was shared.", error);

        return [];
    }
};
