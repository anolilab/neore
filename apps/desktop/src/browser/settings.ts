import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { DEFAULT_PANEL_WIDTH, MIN_PANEL_WIDTH } from "./layout.js";

export interface BrowserSettings {
    /** The browser panel is there at all. Opt-in: anything but `true` means off. */
    enabled: boolean;
    /** The panel's width as the person last dragged it. */
    width: number;
}

export const DEFAULT_SETTINGS: BrowserSettings = { enabled: false, width: DEFAULT_PANEL_WIDTH };

const MAX_WIDTH = 10_000;

/** Each field falls back on its own, so one bad value never turns a switch on. */
export const parseSettings = (raw: string): BrowserSettings => {
    let data: unknown;

    try {
        data = JSON.parse(raw);
    } catch {
        return DEFAULT_SETTINGS;
    }

    const { enabled, width } = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;

    return {
        enabled: enabled === true,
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
