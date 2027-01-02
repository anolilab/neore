import { readStoredUser, readStoredUserOrThrow } from "../auth/grant-store";
import { secureGrantStore } from "../auth/secure-store";
import { createLaunchReads } from "./early-reads";

/**
 * The app's launch reads, over the keychain and the offline copy. Started by `start-launch-reads.ts`, which runs before the bundle
 * has loaded: the copy's modules (the cache, and the client runtime behind it) are therefore asked for only when an account is known.
 */
export const launchReads = createLaunchReads({
    bindCache: async (userId) => {
        const { getOfflineCache } = await import("../offline/database");

        await getOfflineCache().bindOwner(userId);
    },
    readUser: async () => await readStoredUserOrThrow(secureGrantStore),
    readUserAgain: async () => await readStoredUser(secureGrantStore),
});
