/** The profiles there are on this computer, read from what is on disk, and emptying one. */
import { readdirSync } from "node:fs";
import path from "node:path";

import type { Session, WebContents } from "electron";

import { isProfileId, PERSON_PROFILE } from "./profile.js";
import { beginRound } from "./request-rounds.js";
import { siteAccess } from "./site-access.js";

export interface ProfileView {
    id: string;
    label: string;
}

/** Electron keeps `persist:<name>` in `Partitions/<name>`. */
const PREFIX = "neore-browser-";

/** How long a closed page gets to end by itself before its process is ended. */
const CLOSE_MS = 2000;

/** The profiles that have been used here, and those of `known`. Throws when the disk does not say. */
const usedProfiles = (userData: string, known: string[]): string[] => {
    let folders: string[] = [];

    try {
        folders = readdirSync(path.join(userData, "Partitions"));
    } catch (error) {
        // Not there: no profile has been used yet.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }

    const onDisk = folders.flatMap((folder) => (folder.startsWith(PREFIX) ? [folder.slice(PREFIX.length)] : []));

    return [...new Set([PERSON_PROFILE, ...onDisk, ...known])].filter((id) => isProfileId(id));
};

/** `labels` names the agents this computer has seen; one it has not is shown by its id. */
export const listProfiles = (userData: string, labels: Readonly<Record<string, string>>): ProfileView[] => {
    const known = [PERSON_PROFILE, ...Object.keys(labels)];
    let ids = known;

    try {
        ids = usedProfiles(userData, known);
    } catch {
        // The window lists the ones there is a name for.
    }

    return ids.map((id) => {
        return { id, label: id === PERSON_PROFILE ? "You" : `Agent: ${labels[id] ?? id.slice("agent-".length)}` };
    });
};

/** Signs the profile out everywhere: its cookies, storage, cache and logins, and what its sites were allowed to use. */
const clearProfile = async (profile: string, ses: Session): Promise<void> => {
    beginRound(ses);
    siteAccess.forgetProfile(profile);
    await Promise.all([ses.clearStorageData(), ses.clearCache(), ses.clearCodeCaches({}), ses.clearAuthCache()]);
    await ses.closeAllConnections();
    // What was sent or answered while the above was at it: its answer is refused from here, and a cookie it left goes too.
    beginRound(ses);
    await ses.clearStorageData({ storages: ["cookies"] });
    // Chromium writes its cookies down some time later: a crash before that would bring them back.
    await ses.cookies.flushStore();
};

/** Waits for all of them, also when one fails, and then throws the first failure. */
export const allDone = async (work: Promise<unknown>[]): Promise<void> => {
    const results = await Promise.allSettled(work);
    const failed = results.find((result) => result.status === "rejected");

    if (failed !== undefined) {
        throw failed.reason;
    }
};

/** Ends every page of these sessions and waits for it: one that still runs could write its login back. */
const endPages = async (sessions: Session[], pages: WebContents[]): Promise<void> => {
    await Promise.all(
        pages
            .filter((contents) => sessions.includes(contents.session))
            .map(async (contents) => {
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(() => {
                        contents.once("render-process-gone", () => resolve());
                        contents.forcefullyCrashRenderer();
                    }, CLOSE_MS);

                    contents.once("destroyed", () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    contents.close({ waitForBeforeUnload: false });
                });
            }),
    );
};

/** Ends the pages of these profiles and empties each. One that fails does not stop the others; it is thrown after them. */
export const clearProfiles = async (profiles: { profile: string; ses: Session }[], pages: WebContents[]): Promise<void> => {
    await endPages(
        profiles.map(({ ses }) => ses),
        pages,
    );
    await allDone(profiles.map(async ({ profile, ses }) => await clearProfile(profile, ses)));
};

interface EveryProfile {
    /** Profiles this computer knows of besides those on disk. */
    known: string[];
    pages: () => WebContents[];
    sessionOf: (profile: string) => Session;
    userData: string;
}

/** Empties every profile there is, the person's and each agent's. */
export const clearEveryProfile = async ({ known, pages, sessionOf, userData }: EveryProfile): Promise<void> => {
    const profiles = usedProfiles(userData, known).map((profile) => {
        return { profile, ses: sessionOf(profile) };
    });

    await clearProfiles(profiles, pages());
};
