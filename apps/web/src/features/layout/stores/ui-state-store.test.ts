import { describe, expect, it } from "vitest";

import { defaultKeyboardShortcuts, mergeKeyboardShortcuts, migrateUIState, UI_STATE_VERSION, useUIStateStore } from "./ui-state-store";

describe("default keyboard shortcuts", () => {
    it("carry no binding that nothing registers", () => {
        for (const key of ["createBranch", "pinThread", "search"]) {
            expect(defaultKeyboardShortcuts).not.toHaveProperty(key);
        }
    });
});

describe("thread action defaults against saved bindings", () => {
    it("leaves archive unbound when a saved binding already takes its chord, and keeps that binding", () => {
        const merged = mergeKeyboardShortcuts({ newChat: defaultKeyboardShortcuts.archiveThread });

        expect(merged.archiveThread).toBe("");
        expect(merged.newChat).toBe(defaultKeyboardShortcuts.archiveThread);
    });

    it("binds the jump to a waiting chat for a set saved without it, unless the person has its chord on a command", () => {
        expect(mergeKeyboardShortcuts({ newChat: "ctrl+n" }).nextWaitingChat).toBe("ctrl+j");
        expect(mergeKeyboardShortcuts({ increaseEffort: "ctrl+j" }).nextWaitingChat).toBe("");
        // A key for moving through menus runs only inside one, so the two share the chord.
        expect(mergeKeyboardShortcuts({ listNext: "ctrl+j" }).nextWaitingChat).toBe("ctrl+j");
    });

    it("leaves delete unbound on the same collision", () => {
        expect(mergeKeyboardShortcuts({ newChat: defaultKeyboardShortcuts.deleteThread }).deleteThread).toBe("");
    });

    it("keeps the default when no saved binding takes its chord", () => {
        expect(mergeKeyboardShortcuts({ newChat: "ctrl+j" }).archiveThread).toBe(defaultKeyboardShortcuts.archiveThread);
    });

    it("starts the jump unbound, since browsers reserve every Ctrl+Shift letter it could take", () => {
        expect(defaultKeyboardShortcuts.jumpToLastMessage).toBe("");
        expect(mergeKeyboardShortcuts(undefined).jumpToLastMessage).toBe("");
    });

    it("keeps a jump binding the person saved, even one on a chord another action holds", () => {
        const merged = mergeKeyboardShortcuts({ jumpToLastMessage: "ctrl+shift+k", newChat: "ctrl+shift+k" });

        expect(merged.jumpToLastMessage).toBe("ctrl+shift+k");
    });

    it("drops the thread actions' old defaults from a set saved before version 1, so the new defaults apply", () => {
        const migrated = migrateUIState({ keyboardShortcuts: { archiveThread: "ctrl+a", deleteThread: "ctrl+d", newChat: "ctrl+j" } }, 0) as {
            keyboardShortcuts: Record<string, string>;
        };
        const merged = mergeKeyboardShortcuts(migrated.keyboardShortcuts);

        expect(merged.archiveThread).toBe(defaultKeyboardShortcuts.archiveThread);
        expect(merged.deleteThread).toBe(defaultKeyboardShortcuts.deleteThread);
        expect(merged.newChat).toBe("ctrl+j");
    });

    it("keeps Mod+D for delete when the person chose it from version 1 on", () => {
        const migrated = migrateUIState({ keyboardShortcuts: { deleteThread: "ctrl+d" } }, UI_STATE_VERSION) as {
            keyboardShortcuts: Record<string, string>;
        };

        expect(mergeKeyboardShortcuts(migrated.keyboardShortcuts).deleteThread).toBe("ctrl+d");
    });

    it("drops the jump's retired Ctrl+Shift+J default from a set saved before version 2, so the jump starts unbound", () => {
        const migrated = migrateUIState({ keyboardShortcuts: { jumpToLastMessage: "ctrl+shift+j" } }, 1) as {
            keyboardShortcuts: Record<string, string>;
        };

        expect(mergeKeyboardShortcuts(migrated.keyboardShortcuts).jumpToLastMessage).toBe("");
    });

    it("keeps a jump binding on Ctrl+Shift+J that the person saved from version 2 on", () => {
        const migrated = migrateUIState({ keyboardShortcuts: { jumpToLastMessage: "ctrl+shift+j" } }, UI_STATE_VERSION) as {
            keyboardShortcuts: Record<string, string>;
        };

        expect(mergeKeyboardShortcuts(migrated.keyboardShortcuts).jumpToLastMessage).toBe("ctrl+shift+j");
    });

    it("keeps a binding the user saved for the thread action itself", () => {
        expect(mergeKeyboardShortcuts({ archiveThread: "ctrl+j" }).archiveThread).toBe("ctrl+j");
    });
});

describe("find in thread shortcut", () => {
    const oldFocusSearch = defaultKeyboardShortcuts.findInThread;

    it("gives Find the browser-find chord and Focus Search the shifted one", () => {
        expect(defaultKeyboardShortcuts.findInThread.endsWith("+f")).toBe(true);
        expect(defaultKeyboardShortcuts.focusSearch).toBe(`${defaultKeyboardShortcuts.findInThread.slice(0, -2)}+shift+f`);
    });

    it("moves a Focus Search still on the old default when Find was never saved", () => {
        expect(mergeKeyboardShortcuts({ focusSearch: oldFocusSearch }).focusSearch).toBe(defaultKeyboardShortcuts.focusSearch);
        expect(mergeKeyboardShortcuts({ focusSearch: oldFocusSearch }).findInThread).toBe(oldFocusSearch);
    });

    it("keeps a customised Focus Search", () => {
        expect(mergeKeyboardShortcuts({ focusSearch: "ctrl+j" }).focusSearch).toBe("ctrl+j");
    });

    it("keeps Focus Search when Find is already saved", () => {
        expect(mergeKeyboardShortcuts({ findInThread: "ctrl+g", focusSearch: oldFocusSearch }).focusSearch).toBe(oldFocusSearch);
    });

    it("leaves Find unbound for a user who unbound Focus Search", () => {
        expect(mergeKeyboardShortcuts({ focusSearch: "" }).findInThread).toBe("");
        expect(mergeKeyboardShortcuts({ findInThread: "ctrl+g", focusSearch: "" }).findInThread).toBe("ctrl+g");
    });

    it("leaves Send and Next Thread unbound for any saved set without it, so Cmd/Ctrl+Enter keeps sending and staying", () => {
        expect(mergeKeyboardShortcuts({ newChat: "ctrl+j" }).sendAndNextThread).toBe("");
        expect(mergeKeyboardShortcuts({ newChat: "ctrl+enter" }).sendAndNextThread).toBe("");
        expect(mergeKeyboardShortcuts({ newChat: "cmd+enter" }).sendAndNextThread).toBe("");
        expect(mergeKeyboardShortcuts(undefined).sendAndNextThread).toBe("");
        // A key the person recorded for it is theirs.
        expect(mergeKeyboardShortcuts({ newChat: "ctrl+j", sendAndNextThread: "ctrl+enter" }).sendAndNextThread).toBe("ctrl+enter");
    });

    it("fills every default for nothing saved", () => {
        expect(mergeKeyboardShortcuts(undefined)).toEqual(defaultKeyboardShortcuts);
    });
});

describe("focus-area keys", () => {
    it("clears a saved binding on F6 or Shift+F6, so it cannot run beside focus navigation", () => {
        const merged = mergeKeyboardShortcuts({ help: "f6", newChat: "Shift+F6", newTemporaryChat: "ctrl+f6" });

        expect(merged.help).toBe("");
        expect(merged.newChat).toBe("");
        expect(merged.newTemporaryChat).toBe("ctrl+f6");
    });

    it("refuses a binding on F6 when one is set in the store", () => {
        useUIStateStore.getState().setKeyboardShortcuts({ help: "f6" });

        expect(useUIStateStore.getState().keyboardShortcuts.help).toBe("");
    });
});

describe("persisted state", () => {
    it("does not load the search state an older snapshot still carries", () => {
        const merged = useUIStateStore.persist.getOptions().merge?.({ search: { query: "old" } }, useUIStateStore.getState());

        expect(merged).not.toHaveProperty("search");
    });

    it("holds no search state: the thread search keeps its own, and nothing remembers past searches", () => {
        useUIStateStore.getState().setRightSidebarWidth(400);

        expect(useUIStateStore.getState()).not.toHaveProperty("search");
        expect(useUIStateStore.persist.getOptions().partialize?.(useUIStateStore.getState())).not.toHaveProperty("search");
    });
});
