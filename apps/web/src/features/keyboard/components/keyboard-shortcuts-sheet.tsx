import { useLingui } from "@lingui/react/macro";
import { Input } from "@neore/ui/components/input";
import { Kbd, KbdGroup } from "@neore/ui/components/kbd";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/responsive-dialog";
import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useEffect, useId, useState } from "react";

import SettingsLink from "@/components/settings/settings-link";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { activeSendAndNextChord } from "../lib/send-and-next-binding";
import { editorChordIdentity } from "../lib/shortcut-identity";
import type { ComposerSendRowId, ShortcutGroupId } from "../lib/shortcut-sheet";
import { composerSendRows, matchesShortcutQuery, resolveShortcuts, SHORTCUT_GROUP_ORDER } from "../lib/shortcut-sheet";

const isEditableTarget = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement &&
    (target.isContentEditable || !!target.closest("input, textarea, select, [contenteditable], [data-composer-input], [role=textbox], [role=combobox]"));

// "?" opens the sheet from anywhere outside a text field. It sits on the window in the capture phase so the thread list's own "?" handler never sees the key and cannot toggle the sheet back shut.
const useQuestionMarkToggle = (): void => {
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (
                event.key !== "?" ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey ||
                event.isComposing ||
                event.repeat ||
                event.defaultPrevented ||
                isEditableTarget(event.target)
            ) {
                return;
            }

            if (isEditableTarget(document.activeElement)) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            useThreadListUIStore.getState().toggleShowKeyboardHelp();
        };

        globalThis.addEventListener("keydown", onKeyDown, { capture: true });

        return () => globalThis.removeEventListener("keydown", onKeyDown, { capture: true });
    }, []);
};

// Every shortcut grouped, with the user's current keys. Open state lives in the thread list UI store so the list's own toggle and the `help` shortcut share it.
const KeyboardShortcutsSheet = ({ shortcuts }: { shortcuts: Partial<KeyboardShortcuts> }) => {
    const { t } = useLingui();
    const open = useThreadListUIStore((state) => state.showKeyboardHelp);
    const setOpen = useThreadListUIStore((state) => state.setShowKeyboardHelp);
    const [query, setQuery] = useState("");
    const sendBehavior = useUIStateStore((state) => state.preferences.sendBehavior);
    const searchId = useId();

    useQuestionMarkToggle();

    const isMac = getPlatformModifierForEvents() === "cmd";

    const groupLabels: Record<ShortcutGroupId, string> = {
        chat: t`Chat`,
        composer: t`Composer`,
        navigation: t`Navigation`,
        threadList: t`Thread list`,
    };

    const labels: Record<string, string> = {
        archiveThread: t`Archive open thread`,
        audioRecord: t`Record audio`,
        closeTab: t`Close chat tab (split view)`,
        commandPalette: t`Open command palette`,
        copyLastCodeBlock: t`Copy last code block`,
        decreaseEffort: t`Lower reasoning effort`,
        deleteThread: t`Delete open thread`,
        escape: t`Cancel or close`,
        findInThread: t`Find in thread`,
        firstItem: t`Go to first item`,
        focusSearch: t`Search threads`,
        goToTab: t`Go to chat tab 1 to 9 (split view)`,
        help: t`Show keyboard shortcuts`,
        jumpToLastMessage: t`Jump to my last message`,
        helpKey: t`Show keyboard shortcuts (outside text fields)`,
        increaseEffort: t`Raise reasoning effort`,
        lastItem: t`Go to last item`,
        listCancel: t`Leave selection or navigation`,
        listNavigate: t`Navigate threads`,
        listOpen: t`Open thread`,
        listSelectAll: t`Select all (in selection mode)`,
        newChat: t`New chat`,
        newTemporaryChat: t`New temporary chat`,
        nextItem: t`Next item`,
        nextTab: t`Next chat tab (split view)`,
        openModelPicker: t`Open model picker`,
        prevItem: t`Previous item`,
        previousTab: t`Previous chat tab (split view)`,
        promptSearch: t`Search sent prompts (in the composer)`,
        recentChat: t`Switch to a recent chat (hold Ctrl, press again for the next)`,
        sendAndNextThread: t`Send and open next thread`,
        sidebarLeft: t`Toggle left sidebar`,
        sidebarRight: t`Toggle right sidebar`,
    };

    // Named after the command, so a search for it finds the row that stands for it.
    const sendAnywhereAndNextLabel = t`Send from any mode (in a chat: ${labels.sendAndNextThread})`;
    const sendLabels: Record<ComposerSendRowId, string> = {
        composerNewline: t`New line in message`,
        sendAnywhere: t`Send from any mode`,
        sendMessage: t`Send message`,
    };

    // The command's key as it acts for this send setting: its Cmd/Ctrl+Enter default is listed only while Enter sends.
    const sendAndNextChord = activeSendAndNextChord(shortcuts.sendAndNextThread, sendBehavior, shortcuts);
    const resolvedAll = resolveShortcuts({ ...shortcuts, sendAndNextThread: sendAndNextChord }, isMac).map((item) => {
        return { group: item.entry.group, id: item.entry.id, keys: item.keys, label: labels[item.entry.id] ?? item.entry.id };
    });
    // The send chords follow the user's send setting, so they are built here rather than from the stored bindings.
    // Every send row stays: the command is only in a thread's composer, so the new-chat composer still sends on its chord.
    const rawSendRows = composerSendRows(sendBehavior, isMac);
    // The any-mode send is Cmd/Ctrl+Enter, which the command also takes by default: the editor reads Command and Control as one key.
    const isSameKey =
        sendAndNextChord !== undefined &&
        rawSendRows.some((row) => row.id === "sendAnywhere") &&
        editorChordIdentity(sendAndNextChord) === editorChordIdentity("ctrl+enter");
    // The command on the key that already sends from any mode is that send, with the thread change added in a thread: one row says so, not
    // two send actions on one key.
    const resolved = isSameKey ? resolvedAll.filter((row) => row.id !== "sendAndNextThread") : resolvedAll;
    const sendRows = rawSendRows.map((row) => {
        return {
            group: "composer" as const,
            id: row.id,
            keys: row.keys,
            label: row.id === "sendAnywhere" && isSameKey ? sendAnywhereAndNextLabel : sendLabels[row.id],
        };
    });
    const sections = SHORTCUT_GROUP_ORDER.map((group) => {
        return {
            group,
            rows: [...resolved, ...sendRows]
                .filter((row) => row.group === group && row.keys.length > 0)
                .filter((row) => matchesShortcutQuery(query, row.label, groupLabels[group], row.keys)),
        };
    }).filter((section) => section.rows.length > 0);

    return (
        <Dialog
            onOpenChange={(next) => {
                setOpen(next);

                if (!next) {
                    setQuery("");
                }
            }}
            open={open}
        >
            <DialogContent className="max-w-lg" data-testid="keyboard-shortcuts-sheet">
                <DialogHeader>
                    <DialogTitle>{t`Keyboard shortcuts`}</DialogTitle>
                    <DialogDescription>
                        {t`The keys you have set now.`}{" "}
                        <SettingsLink className="text-primary-text underline-offset-4 hover:underline" onClick={() => setOpen(false)} tab="app-keyboard">
                            {t`Customize`}
                        </SettingsLink>
                    </DialogDescription>
                </DialogHeader>
                <DialogPanel>
                    <label className="sr-only" htmlFor={searchId}>
                        {t`Filter shortcuts`}
                    </label>
                    <Input
                        autoComplete="off"
                        id={searchId}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder={t`Filter shortcuts`}
                        type="search"
                        value={query}
                    />
                    <div className="mt-4 space-y-5">
                        {sections.map((section) => (
                            <section aria-labelledby={`${searchId}-${section.group}`} key={section.group}>
                                <h3 className="text-muted-foreground mb-2 text-xs font-semibold tracking-wide uppercase" id={`${searchId}-${section.group}`}>
                                    {groupLabels[section.group]}
                                </h3>
                                <dl className="space-y-1.5 text-sm">
                                    {section.rows.map((row) => (
                                        <div className="flex items-center justify-between gap-4" key={row.id}>
                                            <dt>{row.label}</dt>
                                            <dd>
                                                <KbdGroup>
                                                    {row.keys.map((key, index) => (
                                                        <Kbd key={`${key}-${row.keys.slice(0, index).join("")}`}>{key}</Kbd>
                                                    ))}
                                                </KbdGroup>
                                            </dd>
                                        </div>
                                    ))}
                                </dl>
                            </section>
                        ))}
                        <p aria-live="polite" className="text-muted-foreground text-sm" role="status">
                            {sections.length === 0 ? t`No shortcuts match "${query}".` : ""}
                        </p>
                    </div>
                </DialogPanel>
            </DialogContent>
        </Dialog>
    );
};

export default KeyboardShortcutsSheet;
