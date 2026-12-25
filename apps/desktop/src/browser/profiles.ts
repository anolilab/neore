/** The profiles there are on this computer, read from what is on disk, and emptying one. */
import { readdirSync } from "node:fs";
import path from "node:path";

import type { Session } from "electron";

import { isProfileId, PERSON_PROFILE } from "./profile.js";
import { siteAccess } from "./site-access.js";

export interface ProfileView {
    id: string;
    label: string;
}

/** Electron keeps `persist:<name>` in `Partitions/<name>`. */
const PREFIX = "neore-browser-";

/** `labels` names the agents this computer has seen; one it has not is shown by its id. */
export const listProfiles = (userData: string, labels: Readonly<Record<string, string>>): ProfileView[] => {
    let folders: string[] = [];

    try {
        folders = readdirSync(path.join(userData, "Partitions"));
    } catch {
        // No profile has been used yet.
    }

    const onDisk = folders.flatMap((folder) => (folder.startsWith(PREFIX) ? [folder.slice(PREFIX.length)] : []));
    const ids = new Set([PERSON_PROFILE, ...onDisk, ...Object.keys(labels)].filter((id) => isProfileId(id)));

    return [...ids].map((id) => {
        return { id, label: id === PERSON_PROFILE ? "You" : (labels[id] ?? `Agent ${id.slice("agent-".length)}`) };
    });
};

/** Signs the profile out everywhere: its cookies, storage, cache and logins, and what its sites were allowed to use. */
export const clearProfile = async (profile: string, ses: Session): Promise<void> => {
    siteAccess.forgetProfile(profile);
    await Promise.all([ses.clearStorageData(), ses.clearCache(), ses.clearAuthCache()]);
    await ses.closeAllConnections();
};
