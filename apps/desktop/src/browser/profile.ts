/**
 * A profile is one set of cookies and storage. The person has one, and each agent gets its own (`agent-<id>`), so nothing an agent
 * opens can use a login the person made for themselves, or another agent's.
 */
export const PERSON_PROFILE = "person";

const PROFILE_ID = /^(?:person|agent-[a-z0-9]{1,64})$/u;

export const isProfileId = (value: unknown): value is string => typeof value === "string" && PROFILE_ID.test(value);

/** The profile's own Electron partition, kept on disk. Never the default session, which holds the site's login. */
export const partitionOf = (profile: string): string => {
    if (!isProfileId(profile)) {
        throw new Error("browser: not a profile");
    }

    return `persist:neore-browser-${profile}`;
};
