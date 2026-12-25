import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_PANEL_WIDTH, MIN_PANEL_WIDTH } from "./layout.js";
import { isProfileId } from "./profile.js";

export interface BrowserSettings {
    /** The names of the agents that have used the panel, by their profile: what the person knows a profile by. */
    agents: Record<string, string>;
    /** The browser panel is there at all. Opt-in: anything but `true` means off. */
    enabled: boolean;
    /** What agents do in the panel is recorded. Opt-in: anything but `true` means off. */
    record: boolean;
    /** The panel's width as the person last dragged it. */
    width: number;
}

export const DEFAULT_SETTINGS: BrowserSettings = { agents: {}, enabled: false, record: false, width: DEFAULT_PANEL_WIDTH };

const MAX_WIDTH = 10_000;

export const MAX_AGENTS = 200;

/** Each field falls back on its own, so one bad value never turns a switch on. */
export const parseSettings = (raw: string): BrowserSettings => {
    let data: unknown;

    try {
        data = JSON.parse(raw);
    } catch {
        return DEFAULT_SETTINGS;
    }

    const { agents, enabled, record, width } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;

    return {
        agents: Object.fromEntries(
            Object.entries(typeof agents === "object" && agents !== null ? agents : {})
                .filter((entry): entry is [string, string] => isProfileId(entry[0]) && typeof entry[1] === "string")
                .slice(0, MAX_AGENTS),
        ),
        enabled: enabled === true,
        record: record === true,
        width: typeof width === "number" && width >= MIN_PANEL_WIDTH && width <= MAX_WIDTH ? Math.round(width) : DEFAULT_PANEL_WIDTH,
    };
};

export interface SettingsStore {
    get: () => BrowserSettings;
    update: (update: Partial<BrowserSettings>) => BrowserSettings;
}

/** The settings file under app data. Local only: nothing here goes to the backend, and no page can change it. */
export const createSettingsStore = (file: string): SettingsStore => {
    let current = DEFAULT_SETTINGS;

    try {
        current = parseSettings(readFileSync(file, "utf8"));
    } catch {
        // Not written yet.
    }

    return {
        get: () => current,
        update: (update) => {
            const next = { ...current, ...update };
            const temporary = `${file}.${String(process.pid)}.tmp`;

            mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
            writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
            renameSync(temporary, file);
            current = next;

            return current;
        },
    };
};
