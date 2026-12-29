import { StateFile } from "../state-file";
import { DEFAULT_PANEL_WIDTH, MIN_PANEL_WIDTH } from "./layout.js";
import { isProfileId } from "./profile.js";

export interface BrowserSettings {
    /** The names of the agents that have used the panel, by their profile: what the person knows a profile by. */
    agents: Record<string, string>;
    /** The browser panel is there at all. Opt-in: anything but `true` means off. */
    enabled: boolean;
    /** The device this computer was paired as when the profiles were used, null for none. Absent until it was first looked at. */
    pairedAs?: string | null;
    /** What agents do in the panel is recorded. Opt-in: anything but `true` means off. */
    record: boolean;
    /** The pairing the profiles were used under ended, and they are not emptied yet (`sign-out.ts`). */
    signOut: boolean;
    /** The panel's width as the person last dragged it. */
    width: number;
}

export const DEFAULT_SETTINGS: BrowserSettings = { agents: {}, enabled: false, record: false, signOut: false, width: DEFAULT_PANEL_WIDTH };

/** Whose the profiles are, and whether a sign-out is owed, cannot be told any more: they are signed out. */
const DAMAGED: BrowserSettings = { ...DEFAULT_SETTINGS, signOut: true };

const MAX_WIDTH = 10_000;

export const MAX_AGENTS = 200;

/** Each field falls back on its own, so one bad value never turns a switch on. */
export const parseSettings = (raw: string): BrowserSettings => {
    let data: unknown;

    try {
        data = JSON.parse(raw);
    } catch {
        return DAMAGED;
    }

    const { agents, enabled, pairedAs, record, signOut, width } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;

    return {
        agents: Object.fromEntries(
            Object.entries(typeof agents === "object" && agents !== null ? agents : {})
                .filter((entry): entry is [string, string] => isProfileId(entry[0]) && typeof entry[1] === "string")
                .slice(0, MAX_AGENTS),
        ),
        enabled: enabled === true,
        ...((pairedAs === null || typeof pairedAs === "string") && { pairedAs }),
        record: record === true,
        signOut: signOut === true,
        width: typeof width === "number" && width >= MIN_PANEL_WIDTH && width <= MAX_WIDTH ? Math.round(width) : DEFAULT_PANEL_WIDTH,
    };
};

export interface SettingsStore {
    get: () => BrowserSettings;
    update: (update: Partial<BrowserSettings>) => BrowserSettings;
}

/** The settings file under app data. Local only: nothing here goes to the backend, and no page can change it. */
export const createSettingsStore = (file: string): SettingsStore => {
    const stored = new StateFile(file);
    // One that could not be read still says whose the profiles are, so they stay signed in; the panel is off until it can be.
    const unknown = stored.isLost && !stored.isUnreadable ? DAMAGED : DEFAULT_SETTINGS;
    let current = stored.text === undefined ? unknown : parseSettings(stored.text);

    return {
        get: () => current,
        update: (update) => {
            const next = { ...current, ...update };

            // A sign-out that is owed holds without the file too, so an unpair does not fail for it: after a quit the old pairing the file names stands for it.
            if (!stored.isUnreadable || next.enabled) {
                stored.write(`${JSON.stringify(next, null, 2)}\n`);
            }

            current = next;

            return current;
        },
    };
};
