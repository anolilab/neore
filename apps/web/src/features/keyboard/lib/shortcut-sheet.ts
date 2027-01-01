import type { SendBehavior } from "@/features/chat/thread/composer-tiptap/send-behavior";
import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";

export type ShortcutGroupId = "chat" | "composer" | "navigation" | "review" | "reviewPages" | "threadList";

/** Either a user-bindable action (shown with the user's current chord) or a key that is fixed in code. */
export type ShortcutEntry = { action: keyof KeyboardShortcuts; group: ShortcutGroupId; id: string } | { fixed: string; group: ShortcutGroupId; id: string };

/** Every chord of the split view's tab keys (`features/chat/split/tab-shortcuts.ts`): the sheet shows 1 to 9 as one row, a binding must avoid each. */
export const TAB_SHORTCUT_CHORDS: ReadonlyArray<string> = [
    "control+alt+pagedown",
    "control+alt+pageup",
    "control+alt+w",
    ...Array.from({ length: 9 }, (_, i) => `control+alt+${i + 1}`),
];

export const SHORTCUT_GROUP_ORDER: ReadonlyArray<ShortcutGroupId> = ["navigation", "chat", "composer", "review", "reviewPages", "threadList"];

export const SHORTCUT_ENTRIES: ReadonlyArray<ShortcutEntry> = [
    { action: "commandPalette", group: "navigation", id: "commandPalette" },
    { action: "help", group: "navigation", id: "help" },
    { fixed: "?", group: "navigation", id: "helpKey" },
    { action: "hideWhileSharing", group: "navigation", id: "hideWhileSharing" },
    { action: "sidebarLeft", group: "navigation", id: "sidebarLeft" },
    { action: "sidebarRight", group: "navigation", id: "sidebarRight" },
    { action: "focusSearch", group: "navigation", id: "focusSearch" },
    { action: "firstItem", group: "navigation", id: "firstItem" },
    { action: "lastItem", group: "navigation", id: "lastItem" },
    { action: "prevItem", group: "navigation", id: "prevItem" },
    { action: "nextItem", group: "navigation", id: "nextItem" },
    // Fixed (`list-keys.ts`), with the literal Control key; the two after them are the person's own.
    { fixed: "control+p", group: "navigation", id: "listPreviousFixed" },
    { fixed: "control+n", group: "navigation", id: "listNextFixed" },
    { action: "listPrevious", group: "navigation", id: "listPrevious" },
    { action: "listNext", group: "navigation", id: "listNext" },
    { action: "escape", group: "navigation", id: "escape" },
    { action: "newChat", group: "chat", id: "newChat" },
    { action: "newTemporaryChat", group: "chat", id: "newTemporaryChat" },
    { action: "nextWaitingChat", group: "chat", id: "nextWaitingChat" },
    { action: "findInThread", group: "chat", id: "findInThread" },
    { action: "jumpToLastMessage", group: "chat", id: "jumpToLastMessage" },
    { action: "previousTurn", group: "chat", id: "previousTurn" },
    { action: "nextTurn", group: "chat", id: "nextTurn" },
    { action: "askAside", group: "chat", id: "askAside" },
    { action: "openModelPicker", group: "chat", id: "openModelPicker" },
    { action: "copyLastCodeBlock", group: "chat", id: "copyLastCodeBlock" },
    { action: "readAloud", group: "chat", id: "readAloud" },
    { action: "toggleThreadRead", group: "chat", id: "toggleThreadRead" },
    { action: "archiveThread", group: "chat", id: "archiveThread" },
    { action: "deleteThread", group: "chat", id: "deleteThread" },
    // Fixed (`features/chat/split/tab-shortcuts.ts`): the literal Control key with Alt, which no browser takes for its own tabs.
    { fixed: "control+alt+pagedown", group: "chat", id: "nextTab" },
    { fixed: "control+alt+pageup", group: "chat", id: "previousTab" },
    { fixed: "control+alt+w", group: "chat", id: "closeTab" },
    { fixed: "control+alt+1", group: "chat", id: "goToTab" },
    // Fixed (`features/chat/recent/recent-chats.ts`): held, each press of the key left of 1 steps to an older chat.
    { fixed: "control+`", group: "chat", id: "recentChat" },
    { action: "audioRecord", group: "composer", id: "audioRecord" },
    { action: "increaseEffort", group: "composer", id: "increaseEffort" },
    { action: "decreaseEffort", group: "composer", id: "decreaseEffort" },
    { action: "sendAndNextThread", group: "composer", id: "sendAndNextThread" },
    // Fixed in the composer (`prompt-search-key.ts`): Ctrl, literally, so it stays out of the browser's reload.
    { fixed: "control+r", group: "composer", id: "promptSearch" },
    // Fixed (`review-keys.ts`): bare letters, live only while focus is inside the files or the diff.
    { fixed: "j", group: "review", id: "reviewNextChange" },
    { fixed: "k", group: "review", id: "reviewPreviousChange" },
    { fixed: "n", group: "review", id: "reviewNextFile" },
    { fixed: "p", group: "review", id: "reviewPreviousFile" },
    { fixed: "v", group: "review", id: "reviewToggleViewed" },
    { fixed: "u", group: "review", id: "reviewNextUnviewed" },
    // Fixed (`guide-reader.tsx`): bare letters on the guide's own page, never in a field or inside a diff, where the keys above keep their meaning.
    { fixed: "j", group: "reviewPages", id: "guideNextStep" },
    { fixed: "k", group: "reviewPages", id: "guidePreviousStep" },
    // Fixed (`findings-tab.tsx`): bare letters on the findings tab, never in a field, a menu, a dialog or a diff. J and K move between the open ones.
    { fixed: "j", group: "reviewPages", id: "findingNext" },
    { fixed: "k", group: "reviewPages", id: "findingPrevious" },
    { fixed: "f", group: "reviewPages", id: "findingFix" },
    { fixed: "r", group: "reviewPages", id: "findingReply" },
    { fixed: "d", group: "reviewPages", id: "findingDismiss" },
    // Fixed (`develop-page.tsx`): N goes to the next pull request of the queue while one is open, outside a diff, where N is the next file.
    { fixed: "n", group: "reviewPages", id: "queueNext" },
    { fixed: "arrowup+arrowdown", group: "threadList", id: "listNavigate" },
    { fixed: "enter", group: "threadList", id: "listOpen" },
    { fixed: "ctrl+a", group: "threadList", id: "listSelectAll" },
    { fixed: "escape", group: "threadList", id: "listCancel" },
];

const MODIFIERS = new Set(["alt", "cmd", "control", "ctrl", "meta", "shift"]);

const NAMED_KEYS: Record<string, string> = {
    arrowdown: "↓",
    arrowleft: "←",
    arrowright: "→",
    arrowup: "↑",
    backspace: "⌫",
    delete: "Del",
    end: "End",
    enter: "Enter",
    escape: "Esc",
    home: "Home",
    pagedown: "PgDn",
    pageup: "PgUp",
    space: "Space",
    tab: "Tab",
};

const formatKey = (part: string, isMac: boolean): string => {
    const key = part.trim().toLowerCase();

    switch (key) {
        case "alt": {
            return isMac ? "⌥" : "Alt";
        }
        case "cmd":
        case "meta": {
            return isMac ? "⌘" : "Meta";
        }
        // The literal Control key, which is not the platform modifier.
        case "control": {
            return isMac ? "⌃" : "Ctrl";
        }
        // The store keeps the platform modifier as "ctrl"; it is Command on a Mac.
        case "ctrl": {
            return isMac ? "⌘" : "Ctrl";
        }
        case "shift": {
            return isMac ? "⇧" : "Shift";
        }
        default: {
            return NAMED_KEYS[key] ?? (key.length === 1 ? key.toUpperCase() : part.trim());
        }
    }
};

// "ctrl+shift+f" as separate keycaps, ⌘ ⇧ F on a Mac and Ctrl Shift F elsewhere. Empty for an unbound chord.
export const shortcutToKeys = (shortcut: string | undefined, isMac: boolean): string[] => {
    if (!shortcut) {
        return [];
    }

    const parts = shortcut.split("+");

    // "ctrl+/" and "ctrl++" end in the key itself; a trailing empty part is the plus key.
    if (parts.length > 1 && parts.at(-1) === "") {
        parts.splice(-2, 2, "+");
    }

    // Modifiers first, in the order platforms print them.
    const modifiers = parts.filter((part) => MODIFIERS.has(part.toLowerCase()));
    const keys = parts.filter((part) => !MODIFIERS.has(part.toLowerCase()));
    const order = ["control", "ctrl", "meta", "cmd", "alt", "shift"];
    const sorted = modifiers.toSorted((a, b) => order.indexOf(a.toLowerCase()) - order.indexOf(b.toLowerCase()));

    return [...sorted, ...keys].map((part) => formatKey(part, isMac));
};

export type ResolvedShortcut = { entry: ShortcutEntry; keys: string[] };

/** Entries with the keys the user has now; actions without a binding are left out. */
export const resolveShortcuts = (bindings: Partial<KeyboardShortcuts>, isMac: boolean): ResolvedShortcut[] =>
    SHORTCUT_ENTRIES.map((entry) => {
        return {
            entry,
            keys: shortcutToKeys("action" in entry ? bindings[entry.action] : entry.fixed, isMac),
        };
    }).filter((resolved) => resolved.keys.length > 0);

/** Case-insensitive match on the label, the group name or the keys as printed. An empty query matches everything. */
export const matchesShortcutQuery = (query: string, label: string, groupLabel: string, keys: ReadonlyArray<string>): boolean => {
    const needle = query.trim().toLowerCase();

    if (!needle) {
        return true;
    }

    return [label, groupLabel, keys.join(" "), keys.join("+")].some((text) => text.toLowerCase().includes(needle));
};

export type ComposerSendRowId = "composerNewline" | "sendAnywhere" | "sendMessage";

export interface ComposerSendRow {
    id: ComposerSendRowId;
    keys: string[];
}

/**
 * The composer's send and new-line chords for the user's send setting, as keycaps. Cmd/Ctrl+Enter always sends, so it
 * is listed on its own unless it is already the primary chord (button and modEnter modes).
 */
export const composerSendRows = (behavior: SendBehavior, isMac: boolean): ComposerSendRow[] => {
    const enter = shortcutToKeys("enter", isMac);
    const shiftEnter = shortcutToKeys("shift+enter", isMac);
    const modifiedEnter = shortcutToKeys("ctrl+enter", isMac);

    if (behavior === "button" || behavior === "modEnter") {
        return [
            { id: "sendMessage", keys: modifiedEnter },
            { id: "composerNewline", keys: enter },
        ];
    }

    const primary = behavior === "enter" ? enter : shiftEnter;
    const newline = behavior === "enter" ? shiftEnter : enter;

    return [
        { id: "sendMessage", keys: primary },
        { id: "composerNewline", keys: newline },
        { id: "sendAnywhere", keys: modifiedEnter },
    ];
};
