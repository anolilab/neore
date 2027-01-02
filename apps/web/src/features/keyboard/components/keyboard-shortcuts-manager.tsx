import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { HotkeysProvider, useHotkeys } from "react-hotkeys-hook";

import { useKeyboardShortcuts as useUIKeyboardShortcuts } from "@/features/layout/hooks/use-ui-state";
import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { useFocusAreaHotkeys } from "../hooks/use-focus-area-hotkeys";
import { hasAsideFindTarget } from "../lib/aside-find-target";
import { hasFindInThreadTarget } from "../lib/find-in-thread-target";
import { replayAsListArrow } from "../lib/list-keys";
import { convertRecordedShortcutToHotkeysHook, effortCommandsToRegister } from "../lib/recorded-shortcut-converter";
import { activeSendAndNextChord } from "../lib/send-and-next-binding";
import convertShortcutToHotkeysHook from "../lib/shortcut-converter";
import { isTextEntryKeystroke, isUserTypingInInput } from "../lib/text-entry";
import { hasThreadSearchTarget } from "../lib/thread-search-target";
import KeyboardShortcutsSheet from "./keyboard-shortcuts-sheet";
import RecordedShortcut from "./recorded-shortcut";

// Context for keyboard shortcuts
interface KeyboardShortcutsContextType {
    shortcuts: KeyboardShortcuts;
    updateShortcuts: (shortcuts: Partial<KeyboardShortcuts>) => void;
}

const KeyboardShortcutsContext = React.createContext<KeyboardShortcutsContextType | undefined>(undefined);

// The effort commands are bound with modifier chords that work from the composer; a bare key stays with the field.
const createEffortHandler =
    (command: "decreaseEffort" | "increaseEffort", onShortcut?: (action: keyof KeyboardShortcutsConfig, event: KeyboardEvent) => void) =>
    (event: KeyboardEvent): void => {
        if (isTextEntryKeystroke(event)) {
            return;
        }

        event.preventDefault();
        onShortcut?.(command, event);
    };

// Internal component that registers hotkeys
const KeyboardShortcutsHandler: React.FC<{
    onShortcut?: (action: keyof KeyboardShortcutsConfig, event: KeyboardEvent) => void;
    shortcuts: KeyboardShortcuts;
}> = ({ onShortcut, shortcuts }) => {
    useFocusAreaHotkeys();

    // Track if component is mounted using a ref to prevent state updates during unmount

    // Check if we're in an input - use a ref to track this without causing re-renders.
    // Declared up here because the shortcut callbacks below close over it.
    const isInInputRef = useRef(false);

    // Memoize converted shortcuts to prevent unnecessary re-registrations
    const convertedShortcuts = useMemo(() => {
        return {
            archiveThread: convertShortcutToHotkeysHook(shortcuts.archiveThread),
            askAside: convertShortcutToHotkeysHook(shortcuts.askAside),
            audioRecord: convertShortcutToHotkeysHook(shortcuts.audioRecord),
            copyLastCodeBlock: convertShortcutToHotkeysHook(shortcuts.copyLastCodeBlock),
            decreaseEffort: convertRecordedShortcutToHotkeysHook(shortcuts.decreaseEffort),
            deleteThread: convertShortcutToHotkeysHook(shortcuts.deleteThread),
            escape: convertShortcutToHotkeysHook(shortcuts.escape),
            findInThread: convertShortcutToHotkeysHook(shortcuts.findInThread),
            firstItem: convertShortcutToHotkeysHook(shortcuts.firstItem),
            focusSearch: convertShortcutToHotkeysHook(shortcuts.focusSearch),
            help: convertShortcutToHotkeysHook(shortcuts.help),
            increaseEffort: convertRecordedShortcutToHotkeysHook(shortcuts.increaseEffort),
            jumpToLastMessage: convertShortcutToHotkeysHook(shortcuts.jumpToLastMessage),
            lastItem: convertShortcutToHotkeysHook(shortcuts.lastItem),
            newChat: convertShortcutToHotkeysHook(shortcuts.newChat),
            newTemporaryChat: convertShortcutToHotkeysHook(shortcuts.newTemporaryChat),
            nextItem: convertShortcutToHotkeysHook(shortcuts.nextItem),
            openModelPicker: convertShortcutToHotkeysHook(shortcuts.openModelPicker),
            prevItem: convertShortcutToHotkeysHook(shortcuts.prevItem),
            sidebarLeft: convertShortcutToHotkeysHook(shortcuts.sidebarLeft),
            sidebarRight: convertShortcutToHotkeysHook(shortcuts.sidebarRight),
        };
    }, [
        shortcuts.archiveThread,
        shortcuts.askAside,
        shortcuts.audioRecord,
        shortcuts.copyLastCodeBlock,
        shortcuts.decreaseEffort,
        shortcuts.deleteThread,
        shortcuts.escape,
        shortcuts.findInThread,
        shortcuts.firstItem,
        shortcuts.focusSearch,
        shortcuts.help,
        shortcuts.increaseEffort,
        shortcuts.jumpToLastMessage,
        shortcuts.lastItem,
        shortcuts.newChat,
        shortcuts.newTemporaryChat,
        shortcuts.nextItem,
        shortcuts.openModelPicker,
        shortcuts.prevItem,
        shortcuts.sidebarLeft,
        shortcuts.sidebarRight,
    ]);

    // Saved bindings can reach us from elsewhere than the settings form: a chord shared by two commands would run both on one press.
    // A send-and-next chord that does not run (the send mode leaves it off, or another action, effort included, owns it) keeps nothing from them.
    const sendBehavior = useUIStateStore((state) => state.preferences.sendBehavior);
    const effortRegistered = useMemo(
        () => effortCommandsToRegister({ ...shortcuts, sendAndNextThread: activeSendAndNextChord(shortcuts.sendAndNextThread, sendBehavior, shortcuts) }),
        [sendBehavior, shortcuts],
    );

    // Memoize each callback individually to prevent infinite re-renders
    const handleAudioRecord = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("audioRecord", event);
        },
        [onShortcut],
    );

    const handleAskAside = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("askAside", event);
        },
        [onShortcut],
    );

    const handleCopyLastCodeBlock = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("copyLastCodeBlock", event);
        },
        [onShortcut],
    );

    const handleJumpToLastMessage = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("jumpToLastMessage", event);
        },
        [onShortcut],
    );

    const handleArchiveThread = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("archiveThread", event);
        },
        [onShortcut],
    );

    const handleDeleteThread = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            // A held key repeats its keydown: a repeat is never a second delete.
            if (event.repeat) {
                return;
            }

            event.preventDefault();
            onShortcut?.("deleteThread", event);
        },
        [onShortcut],
    );

    const handleEscape = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("escape", event);
        },
        [onShortcut],
    );

    const handleFirstItem = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("firstItem", event);
        },
        [onShortcut],
    );

    const handleFindInThread = useCallback(
        (event: KeyboardEvent) => {
            // Off a thread page the chord keeps its older meaning: the thread list's search, else the browser's find.
            if (!(hasFindInThreadTarget() || hasThreadSearchTarget() || hasAsideFindTarget()) || isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("findInThread", event);
        },
        [onShortcut],
    );

    const handleFocusSearch = useCallback(
        (event: KeyboardEvent) => {
            // Without a search to focus the keystroke belongs to the browser's find.
            if (!hasThreadSearchTarget()) {
                return;
            }

            event.preventDefault();
            onShortcut?.("focusSearch", event);
        },
        [onShortcut],
    );

    const handleHelp = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("help", event);
        },
        [onShortcut],
    );

    const handleDecreaseEffort = useMemo(() => createEffortHandler("decreaseEffort", onShortcut), [onShortcut]);
    const handleIncreaseEffort = useMemo(() => createEffortHandler("increaseEffort", onShortcut), [onShortcut]);

    const handleLastItem = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("lastItem", event);
        },
        [onShortcut],
    );

    const handleNewChat = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("newChat", event);
        },
        [onShortcut],
    );

    const handleNewTemporaryChat = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("newTemporaryChat", event);
        },
        [onShortcut],
    );

    const handleNextItem = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("nextItem", event);
        },
        [onShortcut],
    );

    const handleOpenModelPicker = useCallback(
        (event: KeyboardEvent) => {
            if (isTextEntryKeystroke(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("openModelPicker", event);
        },
        [onShortcut],
    );

    const handlePreviousItem = useCallback(
        (event: KeyboardEvent) => {
            event.preventDefault();
            onShortcut?.("prevItem", event);
        },
        [onShortcut],
    );

    const handleSidebarLeft = useCallback(
        (event: KeyboardEvent) => {
            // Double-check we're not in an input - react-hotkeys-hook should handle this, but be extra safe
            // This is critical for single-letter shortcuts (like "b" for sidebarLeft) that users might customize
            // Check both the ref (for performance) and the event (for accuracy)
            if (isInInputRef.current || isUserTypingInInput(event)) {
                // Don't interfere with typing
                return;
            }

            event.preventDefault();
            onShortcut?.("sidebarLeft", event);
        },
        [onShortcut],
    );

    const handleSidebarRight = useCallback(
        (event: KeyboardEvent) => {
            // Double-check we're not in an input - protects against single-letter shortcuts
            // Check both the ref (for performance) and the event (for accuracy)
            if (isInInputRef.current || isUserTypingInInput(event)) {
                return;
            }

            event.preventDefault();
            onShortcut?.("sidebarRight", event);
        },
        [onShortcut],
    );

    // Register all shortcuts - only enable if shortcut exists and component is mounted
    useHotkeys(
        convertedShortcuts.audioRecord,
        handleAudioRecord,
        {
            description: "Toggle audio recording",
            enabled: !!shortcuts.audioRecord && typeof shortcuts.audioRecord === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.audioRecord, handleAudioRecord],
    );

    useHotkeys(
        convertedShortcuts.askAside,
        handleAskAside,
        {
            description: "Ask a side question",
            enabled: !!shortcuts.askAside && typeof shortcuts.askAside === "string",
            // Enabled in fields so the chord works from the composer; a bare key stays with the field.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.askAside, handleAskAside],
    );

    useHotkeys(
        convertedShortcuts.copyLastCodeBlock,
        handleCopyLastCodeBlock,
        {
            description: "Copy last code block",
            enabled: !!shortcuts.copyLastCodeBlock && typeof shortcuts.copyLastCodeBlock === "string",
            // Enabled in fields so a modifier chord works from the composer. The predicate keeps
            // a bare key from being prevented there, since react-hotkeys-hook prevents by itself.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.copyLastCodeBlock, handleCopyLastCodeBlock],
    );

    useHotkeys(
        convertedShortcuts.archiveThread,
        handleArchiveThread,
        {
            description: "Archive the open thread",
            enabled: !!shortcuts.archiveThread && typeof shortcuts.archiveThread === "string",
            // Never from a text field, modifier chord or not: these two options are what keep it out of the composer (the
            // keystroke check in the handler lets every modifier chord through).
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.archiveThread, handleArchiveThread],
    );

    useHotkeys(
        convertedShortcuts.deleteThread,
        handleDeleteThread,
        {
            description: "Delete the open thread",
            enabled: !!shortcuts.deleteThread && typeof shortcuts.deleteThread === "string",
            // Never from a text field, as archive: these two options keep it out of the composer.
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.deleteThread, handleDeleteThread],
    );

    useHotkeys(
        convertedShortcuts.escape,
        handleEscape,
        {
            description: "Escape/Close",
            enabled: !!shortcuts.escape && typeof shortcuts.escape === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            // A dialog that covers the page closes itself on the key it gets (`useFocusTrap`), not on the one the handler sends to the document.
            ignoreEventWhen: (event: KeyboardEvent) => event.target instanceof Element && event.target.closest('[aria-modal="true"]') !== null,
            preventDefault: true,
        },
        [convertedShortcuts.escape, handleEscape],
    );

    useHotkeys(
        convertedShortcuts.firstItem,
        handleFirstItem,
        {
            description: "Navigate to first item",
            enabled: !!shortcuts.firstItem && typeof shortcuts.firstItem === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.firstItem, handleFirstItem],
    );

    useHotkeys(
        convertedShortcuts.findInThread,
        handleFindInThread,
        {
            description: "Find in thread",
            enabled: !!shortcuts.findInThread && typeof shortcuts.findInThread === "string",
            // A modifier chord must work from the composer and from the find field itself; a bare key stays with the field.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) =>
                !isTextEntryKeystroke(event) && (hasFindInThreadTarget() || hasThreadSearchTarget() || hasAsideFindTarget()),
        },
        [convertedShortcuts.findInThread, handleFindInThread],
    );

    useHotkeys(
        convertedShortcuts.focusSearch,
        handleFocusSearch,
        {
            description: "Focus search",
            enabled: !!shortcuts.focusSearch && typeof shortcuts.focusSearch === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: hasThreadSearchTarget,
        },
        [convertedShortcuts.focusSearch, handleFocusSearch],
    );

    useHotkeys(
        convertedShortcuts.help,
        handleHelp,
        {
            description: "Show help",
            enabled: !!shortcuts.help && typeof shortcuts.help === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.help, handleHelp],
    );

    useHotkeys(
        convertedShortcuts.lastItem,
        handleLastItem,
        {
            description: "Navigate to last item",
            enabled: !!shortcuts.lastItem && typeof shortcuts.lastItem === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.lastItem, handleLastItem],
    );

    useHotkeys(
        convertedShortcuts.newChat,
        handleNewChat,
        {
            description: "New chat",
            enabled: !!shortcuts.newChat && typeof shortcuts.newChat === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.newChat, handleNewChat],
    );

    useHotkeys(
        convertedShortcuts.newTemporaryChat,
        handleNewTemporaryChat,
        {
            description: "New temporary chat",
            enabled: !!shortcuts.newTemporaryChat && typeof shortcuts.newTemporaryChat === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.newTemporaryChat, handleNewTemporaryChat],
    );

    useHotkeys(
        convertedShortcuts.decreaseEffort,
        handleDecreaseEffort,
        {
            description: "Decrease the composer's reasoning effort",
            // A chord another command already has stays with that command. Between the two effort commands, decrease keeps it.
            enabled: effortRegistered.decreaseEffort,
            // Like the model picker: a modifier chord must work from the composer, a bare key must not be taken from a field.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.decreaseEffort, effortRegistered.decreaseEffort, handleDecreaseEffort],
    );

    useHotkeys(
        convertedShortcuts.increaseEffort,
        handleIncreaseEffort,
        {
            description: "Increase the composer's reasoning effort",
            enabled: effortRegistered.increaseEffort,
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.increaseEffort, effortRegistered.increaseEffort, handleIncreaseEffort],
    );

    useHotkeys(
        convertedShortcuts.jumpToLastMessage,
        handleJumpToLastMessage,
        {
            description: "Jump to my last message",
            enabled: !!shortcuts.jumpToLastMessage && typeof shortcuts.jumpToLastMessage === "string",
            // Like the copy shortcut: a modifier chord works from the composer, a bare key stays with the field.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.jumpToLastMessage, handleJumpToLastMessage],
    );

    useHotkeys(
        convertedShortcuts.nextItem,
        handleNextItem,
        {
            description: "Navigate to next item",
            enabled: !!shortcuts.nextItem && typeof shortcuts.nextItem === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.nextItem, handleNextItem],
    );

    useHotkeys(
        convertedShortcuts.openModelPicker,
        handleOpenModelPicker,
        {
            description: "Open the model picker",
            enabled: !!shortcuts.openModelPicker && typeof shortcuts.openModelPicker === "string",
            // Like the copy shortcut: a modifier chord must work from the composer, a bare key must not be taken from a field.
            enableOnContentEditable: true,
            enableOnFormTags: true,
            preventDefault: (event: KeyboardEvent) => !isTextEntryKeystroke(event),
        },
        [convertedShortcuts.openModelPicker, handleOpenModelPicker],
    );

    useHotkeys(
        convertedShortcuts.prevItem,
        handlePreviousItem,
        {
            description: "Navigate to previous item",
            enabled: !!shortcuts.prevItem && typeof shortcuts.prevItem === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.prevItem, handlePreviousItem],
    );

    useEffect(() => {
        const checkInputFocus = () => {
            const activeElement = document.activeElement as HTMLElement | null;

            isInInputRef.current =
                activeElement instanceof HTMLInputElement ||
                activeElement instanceof HTMLTextAreaElement ||
                activeElement?.isContentEditable === true ||
                !!activeElement?.closest("input, textarea, [contenteditable], [data-composer-input]");
        };

        // Check on focus/blur events
        document.addEventListener("focusin", checkInputFocus, { capture: true });
        document.addEventListener("focusout", checkInputFocus, { capture: true });

        // Initial check - use setTimeout to avoid state updates during render
        const initialCheckTimeout = setTimeout(checkInputFocus, 0);

        return () => {
            clearTimeout(initialCheckTimeout);
            document.removeEventListener("focusin", checkInputFocus, true);
            document.removeEventListener("focusout", checkInputFocus, true);
        };
    }, []);

    useHotkeys(
        convertedShortcuts.sidebarLeft,
        handleSidebarLeft,
        {
            description: "Toggle chat list",
            enabled: !!shortcuts.sidebarLeft && typeof shortcuts.sidebarLeft === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.sidebarLeft, handleSidebarLeft],
    );

    useHotkeys(
        convertedShortcuts.sidebarRight,
        handleSidebarRight,
        {
            description: "Toggle chat details",
            enabled: !!shortcuts.sidebarRight && typeof shortcuts.sidebarRight === "string",
            enableOnContentEditable: false,
            enableOnFormTags: false,
            preventDefault: true,
        },
        [convertedShortcuts.sidebarRight, handleSidebarRight],
    );

    // Ahead of every other listener: a chord bound here moves the list even where another command has it (Ctrl+N starts a new chat).
    const { listNext, listPrevious } = shortcuts;

    useEffect(() => {
        const replay = (event: KeyboardEvent) => {
            replayAsListArrow(event, { listNext, listPrevious });
        };

        globalThis.addEventListener("keydown", replay, { capture: true });

        return () => globalThis.removeEventListener("keydown", replay, { capture: true });
    }, [listNext, listPrevious]);

    return (
        <>
            <RecordedShortcut
                command="nextWaitingChat"
                description="Go to the next chat that needs you"
                onShortcut={onShortcut}
                shortcut={shortcuts.nextWaitingChat}
            />
            <RecordedShortcut command="nextTurn" description="Go to the next turn" onShortcut={onShortcut} shortcut={shortcuts.nextTurn} />
            <RecordedShortcut command="previousTurn" description="Go to the previous turn" onShortcut={onShortcut} shortcut={shortcuts.previousTurn} />
            <RecordedShortcut
                command="readAloud"
                description="Read the latest reply aloud, or stop reading"
                onShortcut={onShortcut}
                shortcut={shortcuts.readAloud}
            />
            <RecordedShortcut
                command="toggleThreadRead"
                description="Mark the open chat as unread or read"
                onShortcut={onShortcut}
                shortcut={shortcuts.toggleThreadRead}
            />
        </>
    );
};

export const KeyboardShortcutsManager: React.FC<{
    children: React.ReactNode;
    onShortcut?: (action: keyof KeyboardShortcutsConfig, event: KeyboardEvent) => void;
    shortcuts?: Partial<KeyboardShortcutsConfig>;
}> = ({ children, onShortcut, shortcuts: propertyShortcuts }) => {
    // Get keyboard shortcuts from UI state collection
    const uiKeyboardShortcuts = useUIKeyboardShortcuts();

    // Merge user settings with prop overrides
    const effectiveShortcuts = useMemo(() => {
        return {
            ...uiKeyboardShortcuts.keyboardShortcuts,
            ...propertyShortcuts,
        };
    }, [uiKeyboardShortcuts.keyboardShortcuts, propertyShortcuts]);

    // Update shortcuts using UI state collection
    const updateShortcuts = useCallback(
        (newShortcuts: Partial<KeyboardShortcutsConfig>) => {
            uiKeyboardShortcuts.setKeyboardShortcuts(newShortcuts);
        },
        [uiKeyboardShortcuts],
    );

    // Context value for child components
    const contextValue = useMemo(() => {
        return {
            shortcuts: effectiveShortcuts,
            updateShortcuts,
        };
    }, [effectiveShortcuts, updateShortcuts]);

    return (
        <HotkeysProvider>
            <KeyboardShortcutsContext value={contextValue}>
                <KeyboardShortcutsHandler onShortcut={onShortcut} shortcuts={effectiveShortcuts} />
                <KeyboardShortcutsSheet shortcuts={effectiveShortcuts} />
                {children}
            </KeyboardShortcutsContext>
        </HotkeysProvider>
    );
};

export const useKeyboardShortcuts = (): KeyboardShortcutsContextType => {
    const context = React.use(KeyboardShortcutsContext);

    if (!context) {
        throw new Error("useKeyboardShortcuts must be used within KeyboardShortcutsManager");
    }

    return context;
};

// Hook for specific shortcut actions
export const useShortcut = (action: keyof KeyboardShortcutsConfig): string | undefined => {
    const { shortcuts } = useKeyboardShortcuts();
    const shortcutValue = shortcuts[action];

    // Filter out function properties and return only string shortcuts
    return typeof shortcutValue === "string" ? shortcutValue : undefined;
};

export type KeyboardShortcutsConfig = KeyboardShortcuts;
