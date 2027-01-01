"use client";

import { withoutFocusAreaKeys } from "@neore/backend/auth/shortcut";
import { create } from "zustand";
import type { PersistStorage, StorageValue } from "zustand/middleware";
import { createJSONStorage, persist } from "zustand/middleware";

import type { CodeHighlightThemeId, MermaidThemeId } from "@/features/appearance/lib/code-themes";
import type { ChatWidthId, ContrastId, DarkStyleId, DensityId, MainFontId } from "@/features/appearance/lib/display-preferences";
import type { AccentChoice, ExplicitAppearance } from "@/features/appearance/lib/native-appearance";
import { isListCommand } from "@/features/keyboard/lib/recorded-shortcut-converter";

const platformModifier = "ctrl";

export type SidebarStateValue = {
    isMobileOpen: boolean;
    isOpen: boolean;
};

export type ModalState = {
    data?: unknown;
    isOpen: boolean;
};

/** Accent colour, code-block and diagram themes, UI density, chat width and font family — see `features/appearance`. */
export type AppearanceSettings = {
    /** A preset, or `system` (the OS accent; desktop shell only, never synced to `userSettings`). */
    accentColor: AccentChoice;
    /** Absent means on: long code blocks scroll inside a 24-line cap until expanded. */
    capLongCodeBlocks?: boolean;
    /** How wide the chat column is on a large screen. */
    chatWidth: ChatWidthId;
    codeHighlightTheme: CodeHighlightThemeId;
    /** Absent means off. */
    codeLineNumbers?: boolean;
    /** Absent means `system`: follow the OS `prefers-contrast: more` setting. */
    contrast?: ContrastId;
    /** Absent means `standard`. This device only, never synced to `userSettings`. */
    darkStyle?: DarkStyleId;
    density: DensityId;
    /** Values the user picked (here, or synced from the account); the desktop shell has its own defaults for the rest. */
    explicit?: ExplicitAppearance;
    mainFont: MainFontId;
    mermaidTheme: MermaidThemeId;
    /** The account the `synced` marks came from; another one signing in drops them (`AppearanceSync`). */
    syncedUserId?: string;
};

export type KeyboardShortcuts = {
    /** Archives the open thread, or restores it when archived (`thread-shortcuts-listener.tsx`). */
    archiveThread: string;
    /** Opens the side-question panel beside the thread (`askAside`). */
    askAside: string;
    audioRecord: string;
    commandPalette: string;
    copyLastCodeBlock: string;
    /** Steps the composer's reasoning effort down (`composer.decreaseEffort`). Unbound until the user sets it. */
    decreaseEffort?: string;
    /** Deletes the open thread after the owner confirms (`thread-shortcuts-listener.tsx`). */
    deleteThread: string;
    escape: string;
    /** Opens the find bar over the open thread's messages. Absent in settings saved before it existed. */
    findInThread: string;
    firstItem: string;
    focusSearch: string;
    help: string;
    /** Covers private details on this screen (`features/hiding`); it never uncovers them. Unbound until the person records a key. */
    hideWhileSharing?: string;
    /** Steps the composer's reasoning effort up (`composer.increaseEffort`). Unbound until the user sets it. */
    increaseEffort?: string;
    /** Scrolls the open thread to the newest prompt you sent, so its reply is in view (`jump-to-last-message.tsx`). */
    jumpToLastMessage: string;
    lastItem: string;
    /** Moves down in an open menu or list, beside Arrow Down and Ctrl+N (`list-keys.ts`). Unbound until the person records a key. */
    listNext?: string;
    /** Moves up in an open menu or list, beside Arrow Up and Ctrl+P (`list-keys.ts`). Unbound until the person records a key. */
    listPrevious?: string;
    newChat: string;
    newTemporaryChat: string;
    nextItem: string;
    /** Scrolls the open chat to the next prompt (`turn-navigation.ts`). Unbound until the person records a key. */
    nextTurn?: string;
    /** Opens the next chat of the list's "Needs you" section (`chat/thread-list/components/next-waiting-chat.tsx`). */
    nextWaitingChat: string;
    openModelPicker: string;
    /** Scrolls the open chat to the previous prompt (`turn-navigation.ts`). Unbound until the person records a key. */
    previousTurn?: string;
    prevItem: string;
    /** Reads the open chat's latest reply aloud, or stops the reading (`read-aloud-shortcut.tsx`). Unbound until the person records a key. */
    readAloud?: string;

    /**
     * Sends the composer's message, then opens the next thread in the sidebar's order (`composer.sendAndNextThread`). Absent in
     * settings saved before it existed, and unbound by default: it runs only on a key the person records (`send-and-next-binding.ts`).
     */
    sendAndNextThread?: string;
    sidebarLeft: string;
    sidebarRight: string;
    /** Marks the open chat as unread, or as read when it is unread (`thread-shortcuts-listener.tsx`). Unbound until the person records a key. */
    toggleThreadRead?: string;
};

export type Direction = "ltr" | "rtl";

export type LayoutState = {
    direction: Direction;
    fontSize: "small" | "medium" | "large";
    showAvatars: boolean;
    showTimestamps: boolean;
};

export type UserPreferences = {
    /** This browser only: Tab inserts the suggested next prompt in an empty composer. Absent in settings saved before it existed, which counts as on (`acceptsSuggestionWithTab`). */
    acceptSuggestionWithTab: boolean;
    hidePersonalInfo: boolean;
    lastChatId?: string;
    onboardingCompleted: boolean;
    /** Opt-in, this browser only: a chat opens at the last message the person sent, not at its end (`thread-viewport.tsx`). Absent in settings saved before it existed, which counts as off. */
    openAtLastMessage?: boolean;
    /** Which entries of a message's menu stand under it as buttons, by their ids (`message-entry.tsx`). This device only. */
    quickEntries?: { prompt?: ReadonlyArray<string>; reply?: ReadonlyArray<string> };
    /** The accounts (by user id) that switched image resizing off in this browser (`resizesImageAttachments`). Unset is on; an unknown account is on too. */
    resizeOffUsers?: Record<string, true>;
    /** Labs, this browser only: the split view's panes keep their width and scroll sideways (`features/chat/split/scrolling-panes`). Absent means off. */
    scrollingPanes?: boolean;
    /** This browser only: selecting text in a message opens the Pin, Quote and Copy toolbar. Absent counts as on (`showsSelectionToolbar`). */
    selectionToolbar?: boolean;
    sendBehavior: "enter" | "shiftEnter" | "modEnter" | "button";
    /** The accounts (by user id) whose thread list is on "Shared" (`features/chat/shared`): this browser only. Unset is their own list. */
    sharedViewUsers?: Record<string, true>;
    showTimestamps: boolean;
    /** This browser only: the side panel's share of the chat area in percent, as last dragged, for every chat. Absent until it is dragged (`side-panel-size.ts`). */
    sidePanelSize?: number;
    soundEffects: boolean;
    /** Opt-in, this browser only: open several chats side by side (`features/chat/split`). */
    splitViewEnabled: boolean;
    /** This browser only: where a click on a link to a chat opens it, the side panel or the main view (`features/chat/split/chat-open-place`). The key keeps its old name. */
    subAgentOpenPlace: "main" | "side";
};

/** Whether Tab inserts the suggested next prompt. On unless it was switched off: a set saved before the setting has no key. */
export const acceptsSuggestionWithTab = (preferences: Pick<Partial<UserPreferences>, "acceptSuggestionWithTab">): boolean =>
    preferences.acceptSuggestionWithTab !== false;

/** Whether selecting text in a message opens its toolbar. On unless it was switched off. */
export const showsSelectionToolbar = (preferences: Pick<Partial<UserPreferences>, "selectionToolbar">): boolean => preferences.selectionToolbar !== false;

/** Whether a photo `userId` attaches to a chat is resized before upload. On unless that account switched it off here; an unknown account is on. */
export const resizesImageAttachments = (preferences: Pick<Partial<UserPreferences>, "resizeOffUsers">, userId: string | undefined): boolean =>
    userId === undefined || preferences.resizeOffUsers?.[userId] !== true;

/** `resizeOffUsers` once `userId` has chosen `resize`: the other accounts' choices are kept. */
export const withImageResizing = (preferences: Pick<Partial<UserPreferences>, "resizeOffUsers">, userId: string, resize: boolean): Record<string, true> => {
    const others = Object.fromEntries(Object.entries(preferences.resizeOffUsers ?? {}).filter(([id]) => id !== userId));

    return resize ? others : { ...others, [userId]: true };
};

/** What "Reset to Defaults" restores. */
export const defaultKeyboardShortcuts: KeyboardShortcuts = {
    archiveThread: `${platformModifier}+shift+a`,
    askAside: `${platformModifier}+shift+e`,
    audioRecord: `${platformModifier}+shift+r`,
    commandPalette: `${platformModifier}+k`,
    copyLastCodeBlock: `${platformModifier}+shift+x`,
    deleteThread: `${platformModifier}+shift+backspace`,
    escape: "escape",
    findInThread: `${platformModifier}+f`,
    firstItem: "home",
    focusSearch: `${platformModifier}+shift+f`,
    help: `${platformModifier}+/`,
    // No default chord. Shift+ArrowUp selects text in the composer, Ctrl+Shift+J opens devtools, and Ctrl+Shift+L is Edge's paste-and-go;
    // browsers reserve nearly every Ctrl+Shift letter. The jump button still works, and a chord can be set in Settings.
    jumpToLastMessage: "",
    lastItem: "end",
    newChat: `${platformModifier}+n`,
    newTemporaryChat: `${platformModifier}+shift+n`,
    nextItem: "arrowdown",
    // "J" for jump. Not a chord a browser keeps for itself (Ctrl+J opens downloads, which a page may take over), none of macOS's or
    // Windows' own, not in the desktop app's menu, and no other command here has it.
    nextWaitingChat: `${platformModifier}+j`,
    openModelPicker: `${platformModifier}+shift+m`,
    prevItem: "arrowup",
    // Unbound until the person records a key (Settings > Keyboard): Cmd/Ctrl+Enter already sends and stays, and a new default must not move
    // everyone who sends that way off their thread.
    sendAndNextThread: "",
    sidebarLeft: `${platformModifier}+b`,
    sidebarRight: `${platformModifier}+shift+b`,
};

/** The thread actions' old defaults, which sets saved before they were removed still carry. */
const RETIRED_DEFAULTS: Readonly<Partial<Record<keyof KeyboardShortcuts, string>>> = {
    archiveThread: `${platformModifier}+a`,
    deleteThread: `${platformModifier}+d`,
};

/** `saved` without a binding still equal to its retired default; for sets saved before the thread actions returned (`migrateUIState`). */
const withoutRetiredDefaults = (saved: Partial<KeyboardShortcuts> | undefined): Partial<KeyboardShortcuts> | undefined => {
    if (saved === undefined) {
        return undefined;
    }

    const kept = { ...saved };

    for (const [key, retired] of Object.entries(RETIRED_DEFAULTS) as [keyof KeyboardShortcuts, string][]) {
        if (kept[key] === retired) {
            delete kept[key];
        }
    }

    return kept;
};

/** The jump's default before version 2: browsers take Ctrl+Shift+J for the devtools console, so the jump never ran for them. */
const RETIRED_JUMP_DEFAULT = `${platformModifier}+shift+j`;

/** `saved` without a jump binding still on the retired chord; for sets saved before version 2 (`migrateUIState`). */
const withoutRetiredJumpDefault = (saved: Partial<KeyboardShortcuts> | undefined): Partial<KeyboardShortcuts> | undefined => {
    if (saved === undefined) {
        return undefined;
    }

    const kept = { ...saved };

    if (kept.jumpToLastMessage === RETIRED_JUMP_DEFAULT) {
        delete kept.jumpToLastMessage;
    }

    return kept;
};

/**
 * The persisted UI state's version: 1 since the thread actions returned with new defaults; 2 since the jump moved off Ctrl+Shift+J.
 */
export const UI_STATE_VERSION = 2;

/**
 * Brings persisted UI state from an older version up to date. A set saved before version 1 still carries the thread actions'
 * defaults from before they were removed (Mod+A, Mod+D), which nobody chose: they are dropped, so the new defaults apply instead of
 * archiving on select-all or deleting on the bookmark key. A binding saved from version 1 on is the person's own, Mod+D included.
 * A set saved before version 2 may hold the jump on its retired Ctrl+Shift+J default, also never chosen: it is dropped the same way.
 */
export const migrateUIState = (persisted: unknown, version: number): unknown => {
    if (version >= UI_STATE_VERSION || typeof persisted !== "object" || persisted === null) {
        return persisted;
    }

    const state = persisted as { keyboardShortcuts?: Partial<KeyboardShortcuts> };
    let { keyboardShortcuts } = state;

    if (version < 1) {
        keyboardShortcuts = withoutRetiredDefaults(keyboardShortcuts);
    }

    if (version < 2) {
        keyboardShortcuts = withoutRetiredJumpDefault(keyboardShortcuts);
    }

    return { ...state, keyboardShortcuts };
};

/**
 * Saved bindings merged over the defaults. `findInThread` took Mod+F from Focus Search, so a user who
 * never changed Focus Search (still the old default) and has no Find saved moves to the new default;
 * a custom Focus Search is theirs and stays.
 */
export const mergeKeyboardShortcuts = (saved: Partial<KeyboardShortcuts> | undefined): KeyboardShortcuts => {
    // A binding on F6 or Shift+F6 is cleared: those keys move focus, and a saved action on them would run as well.
    const merged = withoutFocusAreaKeys({ ...defaultKeyboardShortcuts, ...saved });

    // The thread actions and the jump to a waiting chat are newer than many saved sets. A saved binding already on one of their default
    // chords would make both fire, so the new action stays unbound there; a binding the user saved for it is theirs and stays. Send and
    // Next Thread has no default chord, so a saved set without it keeps what its owner has: Cmd/Ctrl+Enter still sends and stays in the
    // thread.
    for (const key of ["archiveThread", "deleteThread", "nextWaitingChat"] as const) {
        const defaultChord = defaultKeyboardShortcuts[key];
        // For the jump, a list key on the chord takes nothing: it runs only inside an open menu, ahead of every other command.
        const takenBySaved = Object.entries(saved ?? {}).some(
            ([command, chord]) => chord === defaultChord && !(key === "nextWaitingChat" && isListCommand(command)),
        );

        if (saved?.[key] === undefined && takenBySaved) {
            merged[key] = "";
        }
    }

    if (saved?.findInThread === undefined && saved?.focusSearch === `${platformModifier}+f`) {
        merged.focusSearch = defaultKeyboardShortcuts.focusSearch;
    }

    // Focus Search left unbound kept the browser's find; the chord Find now takes stays unbound too.
    if (saved?.findInThread === undefined && saved?.focusSearch === "") {
        merged.findInThread = "";
    }

    return merged;
};

const RIGHT_SIDEBAR_DEFAULT_WIDTH = 280;

export const RIGHT_SIDEBAR_MIN_WIDTH = 240;
export const RIGHT_SIDEBAR_MAX_WIDTH = 600;

const defaultUIState = {
    appearance: {
        accentColor: "default",
        capLongCodeBlocks: true,
        chatWidth: "standard",
        codeHighlightTheme: "default",
        codeLineNumbers: false,
        density: "comfortable",
        mainFont: "inter",
        mermaidTheme: "default",
    } as AppearanceSettings,
    keyboardShortcuts: defaultKeyboardShortcuts,
    layout: { direction: "ltr" as const, fontSize: "medium" as const, showAvatars: true, showTimestamps: true },
    modals: {} as Record<string, ModalState>,
    preferences: {
        acceptSuggestionWithTab: true,
        hidePersonalInfo: false,
        onboardingCompleted: false,
        sendBehavior: "enter" as const,
        showTimestamps: true,
        soundEffects: false,
        splitViewEnabled: false,
        subAgentOpenPlace: "side" as const,
    },
    rightSidebarWidth: RIGHT_SIDEBAR_DEFAULT_WIDTH,
    sidebars: {
        left: { isMobileOpen: false, isOpen: true },
        right: { isMobileOpen: false, isOpen: false },
    } as Record<string, SidebarStateValue>,
};

/** What the store writes to storage (`partialize`). */
type PersistedUIState = Pick<UIStateStore, "appearance" | "keyboardShortcuts" | "layout" | "preferences" | "rightSidebarWidth" | "sidebars">;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The snapshot a `getItem` result holds when it is not a promise (`localStorage` is synchronous) and holds a readable
 * `state` object; `undefined` for anything else, so a malformed snapshot counts as absent rather than blocking a save.
 */
const readSync = <S>(stored: StorageValue<S> | PromiseLike<StorageValue<S> | null> | null): StorageValue<S> | undefined =>
    isRecord(stored) && isRecord(stored.state) ? (stored as StorageValue<S>) : undefined;

/** The stored value, or `null` when storage holds something that does not parse: a corrupt value must not block saving. */
const readStored = (base: PersistStorage<PersistedUIState>, name: string): StorageValue<PersistedUIState> | null => {
    try {
        return base.getItem(name) as StorageValue<PersistedUIState> | null;
    } catch {
        return null;
    }
};

/** The top-level keys of the persisted state: each is compared with this tab's baseline on its own. */
const persistedKeys = ["appearance", "keyboardShortcuts", "layout", "preferences", "rightSidebarWidth", "sidebars"] as const satisfies ReadonlyArray<
    keyof PersistedUIState
>;

/** The persisted state a tab holds after hydrating `state`: what its `merge` selects, so an untouched key compares equal to it. */
const hydratedBaseline = (state: Record<string, unknown>): PersistedUIState => {
    const saved = state as Partial<PersistedUIState>;
    const held: Record<string, unknown> = {};

    for (const key of persistedKeys) {
        held[key] = Object.hasOwn(state, key) ? state[key] : defaultUIState[key];
    }

    return {
        ...(held as unknown as PersistedUIState),
        appearance: { ...defaultUIState.appearance, ...saved.appearance },
        keyboardShortcuts: mergeKeyboardShortcuts(saved.keyboardShortcuts),
        // A snapshot without object preferences hydrates the defaults, so those are the baseline.
        preferences: isRecord(saved.preferences) ? saved.preferences : defaultUIState.preferences,
    };
};

/** The preferences in a readable snapshot, or `undefined` when the snapshot holds none as an object. */
const preferencesOf = (snapshot: StorageValue<PersistedUIState> | undefined): Partial<UserPreferences> | undefined => {
    const preferences = snapshot?.state.preferences;

    return isRecord(preferences) ? preferences : undefined;
};

/**
 * The stored snapshot as this build can borrow fields from it: an older one is migrated first, so a retired binding is not
 * saved again under the current version; one a newer build wrote is not read at all, so its fields are never downgraded.
 * `setItem` refuses to write over a newer snapshot before it gets here.
 */
const borrowableSnapshot = (snapshot: StorageValue<PersistedUIState> | undefined): StorageValue<PersistedUIState> | undefined => {
    if (snapshot === undefined) {
        return undefined;
    }

    const version = typeof snapshot.version === "number" ? snapshot.version : 0;

    if (version > UI_STATE_VERSION) {
        return undefined;
    }

    const migrated = migrateUIState(snapshot.state, version);

    return readSync({ ...snapshot, state: migrated as PersistedUIState });
};

/**
 * What the store actions asked the next write to do. Comparing against the baseline cannot tell a key the caller set to
 * its baseline value, or cleared, from a key it never touched, so the actions say which they meant.
 */
interface WriteIntent {
    /** Keys `setUserPreferences` was given since the last accepted write: they keep this tab's value, or are omitted when cleared. */
    keys: Set<keyof UserPreferences>;
    /** Top-level keys an action replaced since the last accepted write (a shortcut reset): they keep this tab's value even when it equals the baseline. */
    replaced: Set<keyof PersistedUIState>;
    /** A reset ran since the last accepted write: this tab's preferences replace the stored ones without merging. */
    reset: boolean;
    /** The whole state was reset since the last accepted write: this tab's snapshot replaces the stored one without merging. */
    resetAll: boolean;
}

const writeIntent: WriteIntent = { keys: new Set(), replaced: new Set(), reset: false, resetAll: false };

/**
 * Whether the Tab preference this tab holds has reached storage. `unsaved` is the value set here that no snapshot write
 * has stored yet, `undefined` when nothing is waiting. It is not persisted, and it survives a failed write, a missing
 * storage adapter and the settings row unmounting: it clears when a snapshot that holds that value is written.
 */
export const useTabSaveStatus = create<{ unsaved: boolean | undefined }>()(() => {
    return { unsaved: undefined };
});

/**
 * Marks the default Tab value as waiting for storage before a reset writes it, when the reset changes the Tab value this tab
 * holds or replaces a value already waiting. A refused write then leaves the unsaved warning up; the write that stores it clears it.
 */
const markResetTabUnsaved = (current: Partial<UserPreferences>): void => {
    const target = defaultUIState.preferences.acceptSuggestionWithTab;

    if (useTabSaveStatus.getState().unsaved !== undefined || acceptsSuggestionWithTab(current) !== target) {
        useTabSaveStatus.setState({ unsaved: target });
    }
};

/**
 * Storage for the persisted UI state that does not let this tab's older copy undo another tab's change.
 * Every write is a whole snapshot, so a tab that loaded before another tab changed a setting would write that
 * setting back with its next change of anything. A top-level key, and inside `preferences` each preference, that this
 * tab has not changed since it last read or wrote storage takes the stored value; one it changed itself keeps this
 * tab's value.
 */
const createPreferencesMergingStorage = (base: PersistStorage<PersistedUIState> | undefined): PersistStorage<PersistedUIState> | undefined => {
    if (base === undefined) {
        return undefined;
    }

    // The state this tab held when it last read or wrote storage: what its own changes are measured against.
    let known: PersistedUIState = hydratedBaseline({});

    return {
        getItem: (name) => {
            const stored = readStored(base, name);
            const snapshot = readSync(stored);

            if (snapshot !== undefined) {
                known = hydratedBaseline(snapshot.state);
            }

            return stored;
        },
        removeItem: (name) => base.removeItem(name),
        setItem: (name, value) => {
            // A stored value that cannot be read holds nothing this tab must keep, so it does not block the save.
            const stored = readSync(readStored(base, name));

            // A newer build's snapshot is left as it is: writing this build's older shape over it would destroy what that build saved.
            // The change stays in this tab's memory. A Tab change was marked unsaved before the write and nothing here clears it.
            if (stored !== undefined && typeof stored.version === "number" && stored.version > UI_STATE_VERSION) {
                return undefined;
            }

            const snapshot = borrowableSnapshot(stored);
            const theirs = preferencesOf(snapshot);
            const mine = value.state.preferences;
            const merged: UserPreferences = { ...mine };

            if (theirs !== undefined && !writeIntent.reset) {
                // The union of both sides: a key another tab cleared is absent from `theirs` and must not be written back.
                const keys = new Set([...Object.keys(mine), ...Object.keys(theirs)]) as Set<keyof UserPreferences>;

                for (const key of keys) {
                    if (writeIntent.keys.has(key) || JSON.stringify(mine[key]) !== JSON.stringify(known.preferences[key])) {
                        continue;
                    }

                    // Assigned through a wide record: `key` names a different property type each time round.
                    if (Object.hasOwn(theirs, key)) {
                        (merged as Record<string, unknown>)[key] = theirs[key];
                    } else {
                        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- `key` names a preference the other tab cleared.
                        delete (merged as Record<string, unknown>)[key];
                    }
                }
            }

            const state: Record<string, unknown> = { ...value.state, preferences: merged };

            if (snapshot !== undefined && !writeIntent.resetAll) {
                for (const key of persistedKeys) {
                    if (
                        key === "preferences" ||
                        writeIntent.replaced.has(key) ||
                        !Object.hasOwn(state, key) ||
                        JSON.stringify(state[key]) !== JSON.stringify(known[key])
                    ) {
                        continue;
                    }

                    if (Object.hasOwn(snapshot.state, key)) {
                        state[key] = (snapshot.state as Record<string, unknown>)[key];
                    } else {
                        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- `key` names a key the stored snapshot lacks.
                        delete state[key];
                    }
                }
            }

            const written = base.setItem(name, { ...value, state: state as unknown as PersistedUIState });

            const { unsaved } = useTabSaveStatus.getState();

            if (unsaved !== undefined && acceptsSuggestionWithTab(merged) === unsaved) {
                useTabSaveStatus.setState({ unsaved: undefined });
            }

            // This tab's memory and the pending intent move on only once the write is accepted: a failed write (storage full) leaves them in place.
            known = value.state;
            writeIntent.keys.clear();
            writeIntent.replaced.clear();
            writeIntent.reset = false;
            writeIntent.resetAll = false;

            return written;
        },
    };
};

const uiStateStorage = createPreferencesMergingStorage(createJSONStorage<PersistedUIState>(() => localStorage));

interface UIStateStore {
    // Actions
    appearance: AppearanceSettings;
    closeAllModals: () => void;
    closeModal: (modalName: string) => void;
    initializeSidebarStates: (sidebarNames: string[], defaultOpenState: "all" | string[]) => Record<string, SidebarStateValue>;
    keyboardShortcuts: KeyboardShortcuts;
    layout: LayoutState;
    modals: Record<string, ModalState>;
    openModal: (modalName: string, data?: unknown) => void;
    preferences: UserPreferences;
    resetAppearance: () => void;
    resetKeyboardShortcuts: () => void;
    resetLayout: () => void;
    resetSidebarStates: () => void;
    resetUIState: () => void;
    resetUserPreferences: () => void;
    rightSidebarWidth: number;
    setAppearance: (appearance: Partial<AppearanceSettings>) => void;
    setKeyboardShortcuts: (shortcuts: Partial<KeyboardShortcuts>) => void;
    setLayoutState: (layout: Partial<LayoutState>) => void;
    setModalState: (modalName: string, state: Partial<ModalState>) => void;
    setRightSidebarWidth: (width: number) => void;
    setSidebarStates: (states: Record<string, SidebarStateValue>) => void;
    setUserPreferences: (preferences: Partial<UserPreferences>) => void;
    sidebars: Record<string, SidebarStateValue>;
    toggleSidebar: (sidebarName: string) => void;
}

export const useUIStateStore = create<UIStateStore>()(
    persist<UIStateStore, [], [], PersistedUIState>(
        (set, get) => {
            return {
                ...defaultUIState,
                closeAllModals: () => {
                    set((state) => {
                        const modals: Record<string, ModalState> = {};

                        for (const modalName of Object.keys(state.modals)) {
                            modals[modalName] = { data: undefined, isOpen: false };
                        }

                        return { modals };
                    });
                },
                closeModal: (modalName: string) => {
                    set((state) => {
                        return {
                            modals: {
                                ...state.modals,
                                [modalName]: { data: undefined, isOpen: false },
                            },
                        };
                    });
                },
                initializeSidebarStates: (sidebarNames: string[], defaultOpenState: "all" | string[]) => {
                    const defaultOpen = new Set(defaultOpenState === "all" ? sidebarNames : defaultOpenState);
                    const states: Record<string, SidebarStateValue> = {};

                    for (const name of sidebarNames) {
                        states[name] = { isMobileOpen: false, isOpen: defaultOpen.has(name) };
                    }

                    set({ sidebars: states });

                    return states;
                },
                openModal: (modalName: string, data?: unknown) => {
                    set((state) => {
                        return {
                            modals: {
                                ...state.modals,
                                [modalName]: { data, isOpen: true },
                            },
                        };
                    });
                },
                resetAppearance: () => {
                    set({ appearance: defaultUIState.appearance });
                },
                resetKeyboardShortcuts: () => {
                    writeIntent.replaced.add("keyboardShortcuts");
                    set({ keyboardShortcuts: defaultKeyboardShortcuts });
                },
                resetLayout: () => {
                    set({ layout: defaultUIState.layout });
                },
                resetSidebarStates: () => {
                    set({ sidebars: {} });
                },
                resetUIState: () => {
                    writeIntent.reset = true;
                    writeIntent.resetAll = true;
                    markResetTabUnsaved(get().preferences);
                    set(defaultUIState);
                },
                resetUserPreferences: () => {
                    writeIntent.reset = true;
                    markResetTabUnsaved(get().preferences);
                    set({ preferences: defaultUIState.preferences });
                },
                setAppearance: (appearance: Partial<AppearanceSettings>) => {
                    set((state) => {
                        // Marks only accumulate, merged with the latest state: two choices before a re-render keep both.
                        const explicit =
                            appearance.explicit === undefined ? state.appearance.explicit : { ...state.appearance.explicit, ...appearance.explicit };

                        return {
                            appearance: { ...state.appearance, ...appearance, explicit },
                        };
                    });
                },
                setKeyboardShortcuts: (shortcuts: Partial<KeyboardShortcuts>) => {
                    set((state) => {
                        return {
                            keyboardShortcuts: withoutFocusAreaKeys({ ...state.keyboardShortcuts, ...shortcuts }),
                        };
                    });
                },
                setLayoutState: (layout: Partial<LayoutState>) => {
                    set((state) => {
                        return {
                            layout: { ...state.layout, ...layout },
                        };
                    });
                },
                setModalState: (modalName: string, state: Partial<ModalState>) => {
                    set((currentState) => {
                        return {
                            modals: {
                                ...currentState.modals,
                                [modalName]: { ...(currentState.modals[modalName] || { isOpen: false }), ...state },
                            },
                        };
                    });
                },
                setRightSidebarWidth: (width: number) => {
                    set({ rightSidebarWidth: Math.min(RIGHT_SIDEBAR_MAX_WIDTH, Math.max(RIGHT_SIDEBAR_MIN_WIDTH, width)) });
                },
                setSidebarStates: (states: Record<string, SidebarStateValue>) => {
                    set((state) => {
                        return {
                            sidebars: { ...state.sidebars, ...states },
                        };
                    });
                },
                setUserPreferences: (preferences: Partial<UserPreferences>) => {
                    for (const key of Object.keys(preferences) as (keyof UserPreferences)[]) {
                        writeIntent.keys.add(key);
                    }

                    // Marked before the write: a refused write throws out of `set`, and without an adapter `set` never writes.
                    if ("acceptSuggestionWithTab" in preferences) {
                        useTabSaveStatus.setState({ unsaved: acceptsSuggestionWithTab(preferences) });
                    }

                    set((state) => {
                        return {
                            preferences: { ...state.preferences, ...preferences },
                        };
                    });
                },
                toggleSidebar: (sidebarName: string) => {
                    set((state) => {
                        const previous = state.sidebars[sidebarName] || { isMobileOpen: false, isOpen: false };

                        return {
                            sidebars: {
                                ...state.sidebars,
                                [sidebarName]: { ...previous, isOpen: !previous.isOpen },
                            },
                        };
                    });
                },
            };
        },
        {
            migrate: (persisted, version) => migrateUIState(persisted, version) as PersistedUIState,
            name: "neore-ui-state",
            storage: uiStateStorage,
            // 1: the thread actions' retired defaults are dropped from sets saved before (`migrateUIState`).
            // 2: the jump's retired Ctrl+Shift+J default is dropped from sets saved before.
            version: UI_STATE_VERSION,
            // The persisted object replaces the defaults wholesale, so a key added after a
            // user last saved (a new shortcut, a new appearance flag) would be missing.
            merge: (persisted, current) => {
                const saved = { ...(persisted as object | undefined) } as Partial<typeof current> & { search?: unknown };

                // A snapshot saved before the search state was removed still carries it.
                delete saved.search;

                return {
                    ...current,
                    ...saved,
                    appearance: { ...current.appearance, ...saved.appearance },
                    keyboardShortcuts: mergeKeyboardShortcuts(saved.keyboardShortcuts),
                    // A snapshot whose `preferences` is not an object (null, a string) hydrates the defaults instead.
                    preferences: isRecord(saved.preferences) ? saved.preferences : current.preferences,
                };
            },
            partialize: (state): PersistedUIState => {
                return {
                    appearance: state.appearance,
                    keyboardShortcuts: state.keyboardShortcuts,
                    layout: state.layout,
                    preferences: state.preferences,
                    rightSidebarWidth: state.rightSidebarWidth,
                    sidebars: state.sidebars,
                };
            },
        },
    ),
);
