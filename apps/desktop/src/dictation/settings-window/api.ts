import type { Language } from "../settings";
import type { SettingsView } from "../settings-api";

/** What the settings window's preload gives its page (`window.neoreDictationSettings`). */
export interface DictationSettingsWindowApi {
    download: (id: string) => Promise<SettingsView>;
    /** The words typed so far were saved, so the window may close. */
    flushed: (request: number) => Promise<void>;
    get: () => Promise<SettingsView>;
    /** A download or deletion ended; the handler gets a sentence for the status line. Returns the unsubscribe function. */
    onChanged: (handler: (message: string | undefined) => void) => () => void;
    /** The window is about to close: the handler saves what is unsaved. The page then calls `flushed` with the same request number. Returns the unsubscribe function. */
    onFlush: (handler: (request: number) => void) => () => void;
    remove: (id: string) => Promise<SettingsView>;
    update: (update: { enabled?: boolean; language?: Language; model?: string; words?: string[] }) => Promise<SettingsView>;
}
