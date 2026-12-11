import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UserPreferences } from "./ui-state-store";

type StoreModule = typeof import("./ui-state-store");

const STORAGE_KEY = "neore-ui-state";

/** A browser tab: its own module instance, so its own store and its own in-memory copy over the shared `localStorage`. */
const openTab = async (): Promise<StoreModule> => {
    vi.resetModules();

    return await import("./ui-state-store");
};

const storedState = (): Record<string, any> => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").state;

const storedPreferences = (): Partial<UserPreferences> => JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").state.preferences;

describe("preferences written from another tab", () => {
    beforeEach(() => {
        localStorage.clear();
    });

    it("does not treat a save that storage refused as stored, so a later save keeps the opt-out", async () => {
        // A stored snapshot with the switch on, as a browser that has saved settings before holds.
        const seeded = await openTab();

        seeded.useUIStateStore.getState().setUserPreferences({ showTimestamps: true });

        const older = await openTab();
        const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
            throw new DOMException("storage full", "QuotaExceededError");
        });

        try {
            older.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        } catch {
            // The refused write surfaces to the caller; the tab keeps its own value in memory.
        }

        // The refused write leaves the status pending; the next accepted snapshot holds the value and clears it.
        expect(older.useTabSaveStatus.getState().unsaved).toBe(false);

        older.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);
        expect(older.useTabSaveStatus.getState().unsaved).toBeUndefined();
        refused.mockRestore();
    });

    it("saves a preference over a stored snapshot that does not parse", async () => {
        localStorage.setItem(STORAGE_KEY, "{not json");
        const tab = await openTab();

        tab.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);
    });

    it("saves a preference over a stored snapshot whose state is null or not an object", async () => {
        for (const malformed of ['{"state":null,"version":2}', "5", '{"state":{"preferences":"x"},"version":2}']) {
            localStorage.setItem(STORAGE_KEY, malformed);
            const tab = await openTab();

            tab.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });

            expect(storedPreferences().acceptSuggestionWithTab).toBe(false);
        }
    });

    it("keeps Tab-to-accept off when a tab holding an older copy writes its snapshot", async () => {
        const older = await openTab();
        const newer = await openTab();

        newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);

        // The older tab still holds the switch on; any change it makes writes its whole snapshot, and repeated changes do too.
        older.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);
        expect(storedPreferences().showTimestamps).toBe(false);

        older.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);

        const fresh = await openTab();

        expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(false);
    });

    it("keeps the switch off for a browser whose saved settings predate it", async () => {
        // A set saved before the setting existed: no `acceptSuggestionWithTab` key at all.
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({ state: { preferences: { hidePersonalInfo: false, sendBehavior: "enter", showTimestamps: true } }, version: 2 }),
        );

        const older = await openTab();
        const newer = await openTab();

        expect(older.acceptsSuggestionWithTab(older.useUIStateStore.getState().preferences)).toBe(true);

        newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        older.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(false);

        const fresh = await openTab();

        expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(false);
    });

    it("keeps the send behaviour another tab chose", async () => {
        const older = await openTab();
        const newer = await openTab();

        newer.useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        older.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        expect(storedPreferences().sendBehavior).toBe("modEnter");
        expect(storedPreferences().soundEffects).toBe(true);
    });

    it("lets the older tab change the switch itself", async () => {
        const older = await openTab();
        const newer = await openTab();

        newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        older.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        older.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: true });

        expect(storedPreferences().acceptSuggestionWithTab).toBe(true);
    });

    it("keeps the chat text size and appearance another tab saved when a stale tab toggles the Tab switch", async () => {
        const changer = await openTab();
        const stale = await openTab();

        changer.useUIStateStore.getState().setLayoutState({ fontSize: "large" });
        changer.useUIStateStore.getState().setAppearance({ density: "compact" });
        stale.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });

        expect(storedState().layout.fontSize).toBe("large");

        const fresh = await openTab();

        expect(fresh.useUIStateStore.getState().layout.fontSize).toBe("large");
        expect(fresh.useUIStateStore.getState().appearance.density).toBe("compact");
        expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(false);
    });

    it("saves a sidebar change a stale tab made, beside another tab's change to a different key", async () => {
        const changer = await openTab();
        const stale = await openTab();

        changer.useUIStateStore.getState().setLayoutState({ fontSize: "large" });
        stale.useUIStateStore.getState().toggleSidebar("left");

        expect(storedState().sidebars.left.isOpen).toBe(false);
        expect(storedState().layout.fontSize).toBe("large");
    });

    it("a stale tab's shortcut edit is not reverted by another tab's unrelated save", async () => {
        const editor = await openTab();
        const saver = await openTab();

        editor.useUIStateStore.getState().setKeyboardShortcuts({ newChat: "ctrl+alt+n" });
        saver.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        expect(storedState().keyboardShortcuts.newChat).toBe("ctrl+alt+n");

        const fresh = await openTab();

        expect(fresh.useUIStateStore.getState().keyboardShortcuts.newChat).toBe("ctrl+alt+n");
    });

    it("migrates an older tab's snapshot before borrowing its shortcuts, so a retired binding is not saved as a choice", async () => {
        const current = await openTab();
        const retired = "ctrl+shift+j";

        // An older app tab wrote a version 1 snapshot after this tab loaded: it still holds the retired jump binding.
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({ state: { keyboardShortcuts: { ...current.defaultKeyboardShortcuts, jumpToLastMessage: retired } }, version: 1 }),
        );

        current.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");

        expect(stored.version).toBe(current.UI_STATE_VERSION);
        expect(stored.state.keyboardShortcuts?.jumpToLastMessage).not.toBe(retired);
    });

    describe("a snapshot a newer build wrote", () => {
        const seedNewer = async () => {
            const current = await openTab();
            const newer = JSON.stringify({
                state: { keyboardShortcuts: { ...current.defaultKeyboardShortcuts, newChat: "ctrl+alt+z" }, layout: { fontSize: "large" } },
                version: 99,
            });

            localStorage.setItem(STORAGE_KEY, newer);

            return { current, newer };
        };

        it("is left untouched by an unrelated change, which does not throw or raise the Tab warning", async () => {
            const { current, newer } = await seedNewer();

            expect(() => current.useUIStateStore.getState().toggleSidebar("left")).not.toThrow();

            expect(localStorage.getItem(STORAGE_KEY)).toBe(newer);
            expect(current.useUIStateStore.getState().sidebars.left?.isOpen).toBe(false);
            expect(current.useTabSaveStatus.getState().unsaved).toBeUndefined();
        });

        it("is left untouched by a Tab change, which shows the Tab switch as unsaved", async () => {
            const { current, newer } = await seedNewer();

            expect(() => current.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false })).not.toThrow();

            expect(localStorage.getItem(STORAGE_KEY)).toBe(newer);
            expect(current.useTabSaveStatus.getState().unsaved).toBe(false);
            expect(current.acceptsSuggestionWithTab(current.useUIStateStore.getState().preferences)).toBe(false);
        });
    });

    it("a shortcut reset in a tab holding the defaults replaces the bindings another tab saved", async () => {
        const stale = await openTab();
        const changer = await openTab();

        changer.useUIStateStore.getState().setKeyboardShortcuts({ newChat: "ctrl+alt+n" });
        stale.useUIStateStore.getState().resetKeyboardShortcuts();

        const fresh = await openTab();

        expect(fresh.useUIStateStore.getState().keyboardShortcuts.newChat).toBe(fresh.defaultKeyboardShortcuts.newChat);
    });

    it("keeps a shortcut reset for the next save when storage refuses the first write, and still merges unrelated keys", async () => {
        const stale = await openTab();
        const changer = await openTab();

        changer.useUIStateStore.getState().setKeyboardShortcuts({ newChat: "ctrl+alt+n" });
        changer.useUIStateStore.getState().setLayoutState({ fontSize: "large" });

        const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
            throw new DOMException("storage full", "QuotaExceededError");
        });

        try {
            stale.useUIStateStore.getState().resetKeyboardShortcuts();
        } catch {
            // The refused write surfaces to the caller.
        }

        refused.mockRestore();
        stale.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

        expect(storedState().keyboardShortcuts.newChat).toBe(stale.defaultKeyboardShortcuts.newChat);
        expect(storedState().layout.fontSize).toBe("large");

        // The intent is spent once a write is accepted: a later save from the stale tab no longer overrides another tab's bindings.
        changer.useUIStateStore.getState().setKeyboardShortcuts({ newChat: "ctrl+alt+m" });
        stale.useUIStateStore.getState().setUserPreferences({ soundEffects: true });

        expect(storedState().keyboardShortcuts.newChat).toBe("ctrl+alt+m");
    });

    describe("a reset or an explicit change in a tab holding an older copy", () => {
        // The stale tab's baseline already holds the default, so only the caller's intent separates "reset" from "untouched".
        const staleTabBesideAnotherTabsChoice = async () => {
            const older = await openTab();
            const newer = await openTab();

            newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false, soundEffects: true });

            return older;
        };

        it("resetUserPreferences removes the other tab's values from storage", async () => {
            const older = await staleTabBesideAnotherTabsChoice();

            older.useUIStateStore.getState().resetUserPreferences();

            expect(storedPreferences().acceptSuggestionWithTab).toBe(true);
            expect(storedPreferences().soundEffects).toBe(false);

            const fresh = await openTab();

            expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(true);
            expect(fresh.useUIStateStore.getState().preferences.soundEffects).toBe(false);
        });

        it("resetUIState removes the other tab's layout and preference values from storage", async () => {
            const older = await openTab();
            const newer = await openTab();

            newer.useUIStateStore.getState().setLayoutState({ fontSize: "large" });
            newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false, soundEffects: true });

            older.useUIStateStore.getState().resetUIState();

            const fresh = await openTab();

            expect(fresh.useUIStateStore.getState().layout.fontSize).toBe("medium");
            expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(true);
            expect(fresh.useUIStateStore.getState().preferences.soundEffects).toBe(false);
        });

        it("a key set to the value this tab already held is written over the other tab's value", async () => {
            const older = await staleTabBesideAnotherTabsChoice();

            older.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: true });

            expect(storedPreferences().acceptSuggestionWithTab).toBe(true);
            // A key the caller did not supply still takes the other tab's value.
            expect(storedPreferences().soundEffects).toBe(true);
        });

        it("a key cleared explicitly is omitted from storage, and a reload reads the default", async () => {
            // A legacy snapshot without the key: clearing it is not a local change against the baseline, only the recorded intent says so.
            localStorage.setItem(
                STORAGE_KEY,
                JSON.stringify({ state: { preferences: { hidePersonalInfo: false, sendBehavior: "enter", showTimestamps: true } }, version: 2 }),
            );

            const older = await openTab();
            const newer = await openTab();

            newer.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
            expect(storedPreferences().acceptSuggestionWithTab).toBe(false);

            older.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: undefined });

            expect("acceptSuggestionWithTab" in storedPreferences()).toBe(false);

            const fresh = await openTab();

            expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(true);
        });

        it("keeps the reset for the next save when storage refuses the first write", async () => {
            const older = await staleTabBesideAnotherTabsChoice();
            const refused = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
                throw new DOMException("storage full", "QuotaExceededError");
            });

            try {
                older.useUIStateStore.getState().resetUserPreferences();
            } catch {
                // The refused write surfaces to the caller.
            }

            refused.mockRestore();
            older.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

            expect(storedPreferences().acceptSuggestionWithTab).toBe(true);
            expect(storedPreferences().soundEffects).toBe(false);
        });
    });

    it("does not write back a preference another tab cleared when a stale tab saves something else", async () => {
        const seeded = await openTab();

        seeded.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });

        const cleared = await openTab();
        const stale = await openTab();

        cleared.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: undefined });
        expect("acceptSuggestionWithTab" in storedPreferences()).toBe(false);

        stale.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

        expect("acceptSuggestionWithTab" in storedPreferences()).toBe(false);
        expect(storedPreferences().showTimestamps).toBe(false);

        const fresh = await openTab();

        expect(fresh.acceptsSuggestionWithTab(fresh.useUIStateStore.getState().preferences)).toBe(true);
    });

    it("keeps what another tab saved when a tab recovered from missing preferences saves something else", async () => {
        localStorage.setItem(STORAGE_KEY, '{"state":{"preferences":null},"version":2}');

        const recovered = await openTab();
        const other = await openTab();

        other.useUIStateStore.getState().setUserPreferences({ soundEffects: true });
        expect(storedPreferences().soundEffects).toBe(true);

        recovered.useUIStateStore.getState().setUserPreferences({ showTimestamps: false });

        expect(storedPreferences().soundEffects).toBe(true);
    });

    describe("the save status of the Tab preference", () => {
        it("stays unsaved when the browser has no storage, and clears once a snapshot holding the value is written", async () => {
            const denied = vi.spyOn(globalThis, "localStorage", "get").mockImplementation(() => {
                throw new DOMException("denied", "SecurityError");
            });
            const tab = await openTab();

            tab.useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });

            expect(tab.useTabSaveStatus.getState().unsaved).toBe(false);
            expect(tab.acceptsSuggestionWithTab(tab.useUIStateStore.getState().preferences)).toBe(false);

            denied.mockRestore();
        });
    });

    it("hydrates the default preferences from a snapshot whose preferences are null", async () => {
        localStorage.setItem(STORAGE_KEY, '{"state":{"preferences":null},"version":2}');
        const tab = await openTab();

        // Read before any write: the composer and the settings switch read this on first render.
        expect(tab.acceptsSuggestionWithTab(tab.useUIStateStore.getState().preferences)).toBe(true);
        expect(tab.useUIStateStore.getState().preferences.sendBehavior).toBe("enter");
    });
});
