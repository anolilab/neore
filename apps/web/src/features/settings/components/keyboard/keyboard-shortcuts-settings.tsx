"use client";

import { useLingui } from "@lingui/react/macro";
import { isValidShortcut } from "@neore/backend/auth/shortcut";
import { Button } from "@neore/ui/components/button";
import { useAppForm } from "@neore/ui/components/form";
import { Input } from "@neore/ui/components/input";
import { Kbd, KbdGroup } from "@neore/ui/components/kbd";
import { Label } from "@neore/ui/components/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@neore/ui/components/table";
import { eventToShortcut, formatShortcutForDisplay, getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useStore } from "@tanstack/react-form";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import * as z from "zod";

import SettingsCard from "@/components/settings/settings-card";
import { detectPlatform } from "@/features/download/lib/detect-platform";
import { useHidingOffered } from "@/features/hiding/lib/use-hiding-offered";
import useShortcutLabels from "@/features/keyboard/hooks/use-shortcut-labels";
import useShortcutWhen from "@/features/keyboard/hooks/use-shortcut-when";
import { isListCommand } from "@/features/keyboard/lib/list-commands";
import { findEffortConflicts } from "@/features/keyboard/lib/recorded-shortcut-converter";
import type { ReservedChordEnvironment, ReservedChordReason } from "@/features/keyboard/lib/reserved-chords";
import { reservedChordReason } from "@/features/keyboard/lib/reserved-chords";
import { activeSendAndNextChord, isAllowedSendAndNextChord, isRecordableSendAndNextPress } from "@/features/keyboard/lib/send-and-next-binding";
import { editorChordIdentity, shortcutIdentity } from "@/features/keyboard/lib/shortcut-identity";
import {
    composerSendRows,
    matchesShortcutQuery,
    SHORTCUT_ENTRIES,
    SHORTCUT_GROUP_ORDER,
    shortcutToKeys,
    TAB_SHORTCUT_CHORDS,
} from "@/features/keyboard/lib/shortcut-sheet";
import { useKeyboardShortcuts } from "@/features/layout/hooks/use-ui-state";
import type { KeyboardShortcuts } from "@/features/layout/stores/ui-state-store";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import isImeKey from "@/lib/is-ime-key";
import { useCRPC } from "@/lib/lunora/crpc";
import { isNativeShell } from "@/lib/native/bridge";

// Same rule the backend applies on save (`@neore/backend/auth/shortcut`); "" is a cleared binding.
const DUPLICATE_SHORTCUT_MESSAGE = "Already used by another action";
const shortcutValueSchema = z.string().refine(isValidShortcut, { error: "Not a valid shortcut" });
// Send and Next Thread takes its chord before the editor inserts text, and ahead of the commands it would shadow (Ctrl+R's prompt search).
const sendAndNextValueSchema = z.string().refine((value) => value === "" || isAllowedSendAndNextChord(value), {
    error: "Use Cmd/Ctrl or Alt with a key another action does not use",
});

// Exactly the shortcuts this page edits. The store holds more (navigation, audio) that stay fixed.
// Strict, so a key added to the form without a schema entry fails instead of being saved unchecked.
// Two actions on one chord would both fire, so a chord may be bound once; modifier spelling and order do not matter.

// The thread actions also run on a chord a fixed binding already answers to (audio recording, list navigation), so both would fire.
// Only these are checked: other defaults share a chord with a fixed binding (Escape) by design.
const THREAD_ACTION_KEYS = [
    "archiveThread",
    "deleteThread",
    "hideWhileSharing",
    "nextTurn",
    "nextWaitingChat",
    "previousTurn",
    "readAloud",
    "toggleThreadRead",
] as const;

const CTRL_MODIFIER = /\bctrl\b/u;

const keyboardShortcutSchema = z
    .strictObject({
        archiveThread: shortcutValueSchema,
        askAside: shortcutValueSchema,
        commandPalette: shortcutValueSchema,
        copyLastCodeBlock: shortcutValueSchema,
        decreaseEffort: shortcutValueSchema,
        deleteThread: shortcutValueSchema,
        escape: shortcutValueSchema,
        findInThread: shortcutValueSchema,
        focusSearch: shortcutValueSchema,
        help: shortcutValueSchema,
        hideWhileSharing: shortcutValueSchema,
        increaseEffort: shortcutValueSchema,
        listNext: shortcutValueSchema,
        listPrevious: shortcutValueSchema,
        newChat: shortcutValueSchema,
        newTemporaryChat: shortcutValueSchema,
        nextTurn: shortcutValueSchema,
        nextWaitingChat: shortcutValueSchema,
        openModelPicker: shortcutValueSchema,
        previousTurn: shortcutValueSchema,
        readAloud: shortcutValueSchema,
        sendAndNextThread: sendAndNextValueSchema,
        sidebarLeft: shortcutValueSchema,
        sidebarRight: shortcutValueSchema,
        toggleThreadRead: shortcutValueSchema,
    })
    .check((context) => {
        const owners = new Map<string, string[]>();
        const { sendBehavior } = useUIStateStore.getState().preferences;
        const sendValue = context.value.sendAndNextThread;
        // A send-and-next chord the current send mode leaves unbound (the default Cmd/Ctrl+Enter, while Enter does not send) takes nothing.
        const saved = useUIStateStore.getState().keyboardShortcuts as Record<string, string | undefined>;
        const sendIsAllowed = Boolean(sendValue) && isValidShortcut(sendValue) && activeSendAndNextChord(sendValue, sendBehavior, {}) !== undefined;
        // Other actions on the send-and-next chord, as the editor sees it (Control and Command are one key there).
        const sendOwners = sendIsAllowed
            ? Object.entries(context.value)
                  .filter(([key, value]) => key !== "sendAndNextThread" && value && editorChordIdentity(value) === editorChordIdentity(sendValue))
                  .map(([key]) => key)
            : [];
        // The chord was already shared when the form opened, so this save does not make it so: a person who switched the send mode back
        // to Enter finds the stored default under an action that took it meanwhile. The editor leaves the command off there, so the save goes on.
        const sharedAlready =
            sendOwners.length > 0 &&
            sendValue === saved.sendAndNextThread &&
            sendOwners.every((owner) => context.value[owner as keyof typeof context.value] === saved[owner]);
        // Saved bindings this form does not edit (audio recording, list navigation) are owners too: the editor looks at the whole saved map.
        const formKeys = new Set(Object.keys(context.value));
        const savedOwners = sendIsAllowed
            ? Object.entries(saved).filter(
                  ([key, value]) => key !== "sendAndNextThread" && !formKeys.has(key) && value && editorChordIdentity(value) === editorChordIdentity(sendValue),
              )
            : [];
        const savedOwned = savedOwners.length > 0 && sendValue !== saved.sendAndNextThread;
        const sendIsLive = sendIsAllowed && !sharedAlready;

        for (const [key, value] of Object.entries(context.value)) {
            // The list keys run only inside an open menu or list, ahead of every other command, so they may share a chord with one.
            if (isListCommand(key)) {
                continue;
            }

            if (!(value && isValidShortcut(value)) || (key === "sendAndNextThread" && !sendIsLive)) {
                continue;
            }

            const identity = shortcutIdentity(value);

            owners.set(identity, [...(owners.get(identity) ?? []), key]);
        }

        const { listNext, listPrevious } = context.value;

        if (listNext && listPrevious && editorChordIdentity(listNext) === editorChordIdentity(listPrevious)) {
            owners.set("list", ["listNext", "listPrevious"]);
        }

        // A recorded Control chord also answers to Command on a Mac, so the effort commands are judged by what they register.
        // The fixed bindings (audio, list navigation) are not in the form but register at runtime, so they count too.
        // An unbound send-and-next takes no chord from them either.
        const registered: Record<string, string | undefined> = { ...useUIStateStore.getState().keyboardShortcuts, ...context.value };

        if (!sendIsLive) {
            delete registered.sendAndNextThread;
        }

        const effortConflicts = Object.keys(findEffortConflicts(registered));
        const conflicting = new Set([
            ...[...owners.values()].filter((keys) => keys.length > 1).flat(),
            ...effortConflicts,
            ...(sendIsLive ? sendOwners : []),
            ...((sendIsLive && sendOwners.length > 0) || savedOwned ? ["sendAndNextThread"] : []),
        ]);

        for (const key of conflicting) {
            context.issues.push({ code: "custom", input: context.value, message: DUPLICATE_SHORTCUT_MESSAGE, path: [key] });
        }

        // Runtime bindings this page does not edit: audio recording and list navigation. Read from the store, since they can be rebound.
        const runtime = useUIStateStore.getState().keyboardShortcuts;
        // A fixed chord written with Ctrl answers to Cmd as well on a Mac (the list's select-all does), so both count as taken.
        const fixedChords = new Set<string>(
            [
                runtime.audioRecord,
                runtime.nextItem,
                runtime.prevItem,
                runtime.firstItem,
                runtime.lastItem,
                // The review keys run only inside a diff or on the review pages and keep the press from every other command, as the list keys do.
                ...SHORTCUT_ENTRIES.flatMap((entry) =>
                    "fixed" in entry && !isListCommand(entry.id) && entry.group !== "review" && entry.group !== "reviewPages" ? [entry.fixed] : [],
                ),
            ].flatMap((value) => [shortcutIdentity(value), shortcutIdentity(value.replace(CTRL_MODIFIER, "meta"))]),
        );

        for (const key of THREAD_ACTION_KEYS) {
            const value = context.value[key];

            if (value && isValidShortcut(value) && fixedChords.has(shortcutIdentity(value))) {
                context.issues.push({ code: "custom", input: context.value, message: DUPLICATE_SHORTCUT_MESSAGE, path: [key] });
            }
        }

        // The split view's tab keys register at runtime beside every action: none may take their chords (1 to 9 included).
        const tabChords = new Set(TAB_SHORTCUT_CHORDS.map((chord) => shortcutIdentity(chord)));

        for (const [key, value] of Object.entries(context.value)) {
            if (value && isValidShortcut(value) && tabChords.has(shortcutIdentity(value))) {
                context.issues.push({ code: "custom", input: context.value, message: DUPLICATE_SHORTCUT_MESSAGE, path: [key] });
            }
        }

        // The jump is bound outside this form but runs on its chord like any other, so no action in the form may take that chord.
        const jumpValue = runtime.jumpToLastMessage;

        if (jumpValue && isValidShortcut(jumpValue)) {
            const jumpIdentities = new Set<string>([shortcutIdentity(jumpValue), shortcutIdentity(jumpValue.replace(CTRL_MODIFIER, "meta"))]);

            for (const [key, value] of Object.entries(context.value)) {
                if (value && !isListCommand(key) && isValidShortcut(value) && jumpIdentities.has(shortcutIdentity(value))) {
                    context.issues.push({ code: "custom", input: context.value, message: DUPLICATE_SHORTCUT_MESSAGE, path: [key] });
                }
            }
        }
    });

type KeyboardShortcutForm = z.infer<typeof keyboardShortcutSchema>;

const EDITABLE_SHORTCUT_KEYS = Object.keys(keyboardShortcutSchema.shape) as (keyof KeyboardShortcutForm)[];

// A saved Send and Next Thread chord the command now refuses (a bare key, Space, Ctrl+R) shows as cleared, as the composer leaves it unbound.
const pickEditableShortcuts = (shortcuts: Partial<KeyboardShortcuts>): KeyboardShortcutForm =>
    Object.fromEntries(
        EDITABLE_SHORTCUT_KEYS.map((key) => {
            const value = shortcuts[key] ?? "";

            return [key, key === "sendAndNextThread" && value !== "" && !isAllowedSendAndNextChord(value) ? "" : value];
        }),
    ) as KeyboardShortcutForm;

const isDuplicate = (errors: unknown[] | undefined): boolean =>
    (errors ?? []).some((error) => (error as { message?: string } | undefined)?.message === DUPLICATE_SHORTCUT_MESSAGE);

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);

const saveStatus = (state: { canSubmit: boolean; isSubmitting: boolean }): "invalid" | "ready" | "saving" => {
    if (state.isSubmitting) {
        return "saving";
    }

    return state.canSubmit ? "ready" : "invalid";
};

const defaultShortcut = (key: keyof KeyboardShortcutForm): string => formatShortcutForDisplay(defaultKeyboardShortcuts[key] ?? "");

/** The description without its "(Ctrl + Shift + A)": the row's field already shows the key combination. */
const withoutDefaultShortcut = (description: string, key: keyof KeyboardShortcutForm): string => {
    const combo = defaultShortcut(key);

    if (!combo) {
        return description;
    }

    // Half-width or full-width parentheses, the latter in the Japanese catalog, and the space before them if any.
    return description.replace(new RegExp(String.raw`\s*[(（]${combo.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`)}[)）]`), "").trim();
};

const isEditableKey = (key: keyof KeyboardShortcuts): key is keyof KeyboardShortcutForm => Object.hasOwn(keyboardShortcutSchema.shape, key);

/** The keys of a shortcut this page does not change. */
const FixedKeys: FC<{ keys: ReadonlyArray<string> }> = ({ keys }) => {
    const { t } = useLingui();

    if (keys.length === 0) {
        return <span className="text-muted-foreground text-xs">{t`Not set`}</span>;
    }

    return (
        <div className="flex flex-wrap items-center gap-2">
            <KbdGroup>
                {keys.map((key, index) => (
                    <Kbd key={`${key}-${keys.slice(0, index).join("")}`}>{key}</Kbd>
                ))}
            </KbdGroup>
            <span className="text-muted-foreground text-xs">{t`Fixed`}</span>
        </div>
    );
};

const KeyboardShortcutsSettings: FC = () => {
    const { t } = useLingui();

    const shortcutLabels: Record<keyof KeyboardShortcutForm, string> = {
        archiveThread: t`Archive open chat`,
        askAside: t`Ask a side question`,
        commandPalette: t`Command palette`,
        copyLastCodeBlock: t`Copy last code block`,
        decreaseEffort: t`Decrease reasoning effort`,
        deleteThread: t`Delete open chat`,
        escape: t`Escape`,
        findInThread: t`Find in chat`,
        focusSearch: t`Focus search`,
        help: t`Help`,
        hideWhileSharing: t`Hide private details`,
        increaseEffort: t`Increase reasoning effort`,
        listNext: t`Next item in menus`,
        listPrevious: t`Previous item in menus`,
        newChat: t`New chat`,
        newTemporaryChat: t`New temporary chat`,
        nextTurn: t`Next prompt`,
        nextWaitingChat: t`Go to the next chat that needs you`,
        openModelPicker: t`Open model picker`,
        previousTurn: t`Previous prompt`,
        readAloud: t`Read latest reply aloud`,
        sendAndNextThread: t`Send and open next chat`,
        sidebarLeft: t`Chat list or admin menu`,
        sidebarRight: t`Chat details`,
        toggleThreadRead: t`Mark open chat as unread or read`,
    };

    const shortcutDescriptions: Record<keyof KeyboardShortcutForm, string> = {
        archiveThread: t`Archive the open chat, or restore it when it is archived (${defaultShortcut("archiveThread")})`,
        askAside: t`Open the side-question panel without interrupting a running reply (${defaultShortcut("askAside")})`,
        commandPalette: t`Open the command palette and global search (${defaultShortcut("commandPalette")})`,
        copyLastCodeBlock: t`Copy the last code block of the latest assistant reply (${defaultShortcut("copyLastCodeBlock")})`,
        decreaseEffort: t`Lower the composer's reasoning effort by one step. Not bound by default.`,
        deleteThread: t`Delete the open chat after you confirm (${defaultShortcut("deleteThread")})`,
        escape: t`Close dialogs and menus`,
        findInThread: t`Search the open chat's messages and highlight the matches. Leave it unbound to keep the browser's find (${defaultShortcut("findInThread")})`,
        focusSearch: t`Open the chat list search and focus it (${defaultShortcut("focusSearch")})`,
        help: t`Show help dialog (${defaultShortcut("help")})`,
        hideWhileSharing: t`Cover private details on this screen. The key only turns hiding on. Not bound by default.`,
        increaseEffort: t`Raise the composer's reasoning effort by one step. Not bound by default.`,
        listNext: t`Move down in an open menu or list. Arrow Down and Control+N always work. Not bound by default.`,
        listPrevious: t`Move up in an open menu or list. Arrow Up and Control+P always work. Not bound by default.`,
        newChat: t`Start a new chat (${defaultShortcut("newChat")})`,
        newTemporaryChat: t`Start a new temporary chat (${defaultShortcut("newTemporaryChat")})`,
        nextTurn: t`Scroll the open chat to your next prompt. Not bound by default.`,
        nextWaitingChat: t`Open the next chat waiting for your approval or answer, in the order of the chat list (${defaultShortcut("nextWaitingChat")})`,
        openModelPicker: t`Open the model picker in the composer (${defaultShortcut("openModelPicker")})`,
        previousTurn: t`Scroll the open chat to your previous prompt. Not bound by default.`,
        readAloud: t`Read the latest reply of the open chat aloud, or stop reading. The message box keeps the focus. Not bound by default.`,
        sendAndNextThread: t`Send the message, then open the next chat in the sidebar, or a new chat after the last one. While a reply is running it queues or steers the message like a plain send and stays in the chat. It is off until you record a key; Cmd/Ctrl+Enter works for it only while Enter sends.`,
        sidebarLeft: t`Toggle chat list or admin menu (${defaultShortcut("sidebarLeft")})`,
        sidebarRight: t`Toggle chat details (${defaultShortcut("sidebarRight")})`,
        toggleThreadRead: t`Mark the open chat as unread, or as read when it is unread. Not bound by default.`,
    };
    const reservedChordNotes: Record<ReservedChordReason, string> = {
        "app-menu": t`The desktop app's menu may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.`,
        browser: t`Your browser may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.`,
        system: t`Your system may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.`,
    };
    const { keyboardShortcuts, resetKeyboardShortcuts, setKeyboardShortcuts } = useKeyboardShortcuts();
    const sendBehavior = useUIStateStore((state) => state.preferences.sendBehavior);
    // Why a stored send-and-next chord does not run the command: another action's saved shortcut is on it, or the send mode leaves it unbound
    // (the default, while Enter does not send). Nothing for an empty or refused chord.
    // The other actions are read from the form's edited values (over the saved ones the form does not edit), not from what was saved.
    const inactiveReason = (value: string, edited: Readonly<Record<string, string | undefined>>): "conflict" | "mode" | undefined => {
        if (value === "" || !isAllowedSendAndNextChord(value)) {
            return undefined;
        }

        if (activeSendAndNextChord(value, sendBehavior, {}) === undefined) {
            return "mode";
        }

        return activeSendAndNextChord(value, sendBehavior, { ...useUIStateStore.getState().keyboardShortcuts, ...edited }) === undefined
            ? "conflict"
            : undefined;
    };
    // Where the page runs, read after mount: the browser and the desktop shell decide which chords are taken before the page sees them.
    const [environment, setEnvironment] = useState<ReservedChordEnvironment | undefined>(undefined);

    useEffect(() => {
        setEnvironment({ inDesktopShell: isNativeShell(), platform: detectPlatform(navigator.userAgent, navigator.maxTouchPoints).platform });
    }, []);

    const crpc = useCRPC();

    const { mutateAsync: updateUserSettings } = useMutation(crpc.auth.functions.updateUserSettings.mutationOptions());
    const [isRecording, setIsRecording] = useState<string | undefined>(undefined);
    const [pressedKeys, setPressedKeys] = useState<string[]>([]);
    // Reset and Save are one queue: neither starts while the other is in flight, so the last click is the last write.
    const [isResetting, setIsResetting] = useState(false);

    // The one save path: Save and Reset to Defaults both go through it.
    const saveShortcuts = useCallback(
        async (value: Partial<KeyboardShortcuts>, successMessage: string) => {
            try {
                await updateUserSettings({ keyboardShortcuts: value });

                setKeyboardShortcuts(value);

                toast.success(successMessage);
            } catch (error) {
                toast.error(t`Failed to update keyboard shortcuts`);

                throw error;
            }
        },
        [updateUserSettings, setKeyboardShortcuts, t],
    );

    const form = useAppForm({
        defaultValues: pickEditableShortcuts(keyboardShortcuts),
        onSubmit: async ({ value }) => {
            await saveShortcuts(value, t`Keyboard shortcuts updated successfully`);
        },
        validators: { onChange: keyboardShortcutSchema },
    });

    // A string, not `t`: a new function identity per render would tear down the recording listeners mid-press.
    const invalidShortcutMessage = t`That key combination cannot be used as a shortcut`;
    const invalidSendAndNextMessage = t`Use Cmd/Ctrl or Alt with a key that is not a paste, cut or copy key or another action's key`;

    // Handle keyboard recording
    useEffect(() => {
        if (!isRecording) {
            return undefined;
        }

        // One controller for both listeners: the keyup handler is registered from
        // inside keydown, so a keydown that never gets its matching keyup would
        // otherwise leave a pending one-shot listener behind after recording stops.
        const controller = new AbortController();

        const handleKeyDown = (event: KeyboardEvent) => {
            event.preventDefault();
            event.stopPropagation();

            // A modifier on its own is not a shortcut; wait for the key it modifies.
            if (MODIFIER_KEYS.has(event.key)) {
                return;
            }

            // Use the utility function to convert the event to a shortcut string
            const shortcut = eventToShortcut(event);
            // The matcher's own rule for a press (not only the chord's text): a recorded chord must be one that fires.
            const isSendAndNextPressOk = isRecordableSendAndNextPress(event);

            // Split for display purposes
            const keys = shortcut.split("+");

            setPressedKeys(keys);

            // Stop recording on key up
            const handleKeyUp = () => {
                // Keep a combination the backend would refuse out of the form, so Save never greys out unexplained.
                if (isValidShortcut(shortcut) && (isRecording !== "sendAndNextThread" || (isAllowedSendAndNextChord(shortcut) && isSendAndNextPressOk))) {
                    form.setFieldValue(isRecording as keyof KeyboardShortcutForm, shortcut);
                } else {
                    toast.error(isValidShortcut(shortcut) ? invalidSendAndNextMessage : invalidShortcutMessage);
                }

                setIsRecording(undefined);
                setPressedKeys([]);
            };

            document.addEventListener("keyup", handleKeyUp, { once: true, signal: controller.signal });
        };

        document.addEventListener("keydown", handleKeyDown, { signal: controller.signal });

        return () => {
            controller.abort();
        };
    }, [isRecording, form, invalidShortcutMessage, invalidSendAndNextMessage]);

    // The keys as edited, so the filter finds a key that is not saved yet, and the rows a refused save is about.
    const values = useStore(form.store, (state) => state.values);
    const duplicates = useStore(form.store, (state) => EDITABLE_SHORTCUT_KEYS.filter((key) => isDuplicate(state.fieldMeta[key]?.errors)).join(" "));
    const [query, setQuery] = useState("");
    const filterId = useId();
    const { groupLabels, labels, sendLabels } = useShortcutLabels();
    const when = useShortcutWhen();
    const isMac = getPlatformModifierForEvents() === "cmd";
    const refused = new Set(duplicates.split(" "));
    const isHidingOffered = useHidingOffered();

    const rows = [
        ...SHORTCUT_ENTRIES.filter(({ id }) => id !== "hideWhileSharing" || isHidingOffered).map((entry) => {
            const editable = "action" in entry && isEditableKey(entry.action) ? entry.action : undefined;
            const bound = "fixed" in entry ? entry.fixed : keyboardShortcuts[entry.action];

            return {
                editable,
                group: entry.group,
                id: entry.id,
                keys: shortcutToKeys(editable ? values[editable] : bound, isMac),
                label: editable ? shortcutLabels[editable] : (labels[entry.id] ?? entry.id),
                when: when[entry.id] ?? "",
            };
        }),
        ...composerSendRows(sendBehavior, isMac).map((row) => {
            return { editable: undefined, group: "composer" as const, id: row.id, keys: row.keys, label: sendLabels[row.id], when: when[row.id] ?? "" };
        }),
    ];
    // A row whose key is refused stays in view whatever the filter: it is why Save is off.
    const sections = SHORTCUT_GROUP_ORDER.map((group) => {
        return {
            group,
            rows: rows.filter(
                (row) =>
                    row.group === group &&
                    (refused.has(row.id) ||
                        matchesShortcutQuery(
                            query,
                            [row.label, row.when, row.editable ? withoutDefaultShortcut(shortcutDescriptions[row.editable], row.editable) : ""].join(" "),
                            groupLabels[group],
                            row.keys,
                        )),
            ),
        };
    }).filter((section) => section.rows.length > 0);

    const startRecording = (field: string) => {
        setIsRecording(field);
        setPressedKeys([]);
    };

    const stopRecording = () => {
        setIsRecording(undefined);
        setPressedKeys([]);
    };

    const handleReset = useCallback(async () => {
        if (isResetting || form.state.isSubmitting) {
            return;
        }

        const defaults = pickEditableShortcuts(defaultKeyboardShortcuts);

        // Ends a recording in progress, so a later key press cannot write into the form after the reset.
        setIsRecording(undefined);
        setPressedKeys([]);
        setIsResetting(true);

        try {
            // The server keeps its own copy, so it is saved first; on failure the previous bindings stay in place.
            // The whole default set goes, not just the form's keys: the server merges, so a fixed binding (audio,
            // list navigation) it already holds would otherwise survive a reset the local store has applied.
            await saveShortcuts(defaultKeyboardShortcuts, t`Keyboard shortcuts reset to defaults`);

            resetKeyboardShortcuts();
            form.reset(defaults);
        } catch {
            // `saveShortcuts` already told the user.
        } finally {
            setIsResetting(false);
        }
    }, [isResetting, resetKeyboardShortcuts, form, saveShortcuts, t]);

    const renderRecorder = (key: keyof KeyboardShortcutForm) => (
        <form.AppField name={key}>
            {(field) => (
                <div className="flex flex-wrap items-center gap-2">
                    <Input
                        // The field names its own error, so a person who comes back to it hears why it was refused.
                        // The row's description holds the guidance, the field's error and the inactive notice: one reference reads each once.
                        aria-describedby={`${key}-description`}
                        aria-invalid={isDuplicate(field.state.meta.errors) || undefined}
                        className="w-32"
                        id={key}
                        placeholder={t`Not set`}
                        readOnly
                        value={
                            isRecording === key
                                ? formatShortcutForDisplay(pressedKeys.join("+")) || t`Press keys...`
                                : formatShortcutForDisplay(field.state.value || "") || t`Not set`
                        }
                    />
                    <Button
                        aria-label={isRecording === key ? t`Stop ${shortcutLabels[key]}` : t`Record ${shortcutLabels[key]}`}
                        disabled={isResetting}
                        onClick={() => {
                            if (isRecording === key) {
                                stopRecording();
                            } else {
                                startRecording(key);
                            }
                        }}
                        size="sm"
                        type="button"
                        variant={isRecording === key ? "destructive" : "outline"}
                    >
                        {isRecording === key ? t`Stop` : t`Record`}
                    </Button>
                    <Button
                        aria-label={t`Clear ${shortcutLabels[key]}`}
                        disabled={!field.state.value}
                        onClick={() => {
                            form.setFieldValue(key, "");
                        }}
                        size="sm"
                        type="button"
                        variant="ghost"
                    >
                        {t`Clear`}
                    </Button>
                </div>
            )}
        </form.AppField>
    );

    const renderDescription = (key: keyof KeyboardShortcutForm) => (
        <div className="text-muted-foreground mt-1 text-xs leading-normal text-pretty" id={`${key}-description`}>
            {withoutDefaultShortcut(shortcutDescriptions[key], key)}
            <form.Subscribe selector={(state) => isDuplicate(state.fieldMeta[key]?.errors)}>
                {(duplicate) =>
                    duplicate && (
                        <span className="text-destructive mt-1 block" id={`${key}-error`} role="alert">
                            {t`Another action already uses this key combination. Change or clear one of them to save.`}
                        </span>
                    )
                }
            </form.Subscribe>
            {environment && (
                // A note, not an error: the chord still saves, it may just never reach the page.
                <form.Subscribe selector={(state) => reservedChordReason(state.values[key], environment)}>
                    {(reason) =>
                        reason && (
                            <span className="text-muted-foreground mt-1 block" id={`${key}-reserved`}>
                                {reservedChordNotes[reason]}
                            </span>
                        )
                    }
                </form.Subscribe>
            )}
            {key === "sendAndNextThread" && (
                <form.Subscribe selector={(state) => inactiveReason(state.values.sendAndNextThread, state.values)}>
                    {(reason) =>
                        reason && (
                            <span className="text-muted-foreground mt-1 block" id={`${key}-inactive`}>
                                {reason === "conflict"
                                    ? t`Another action uses this key combination, so it does not run the command. Record another key to use it.`
                                    : t`This key does not run the command in the current send mode. Record another key to use it.`}
                            </span>
                        )
                    }
                </form.Subscribe>
            )}
        </div>
    );

    return (
        <SettingsCard
            description={t`Customize keyboard shortcuts for common actions. Click "Record" and press your desired key combination.`}
            title={t`Keyboard shortcuts`}
        >
            <form.AppForm>
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        void form.handleSubmit();
                    }}
                >
                    <div className="@container py-3">
                        <label className="sr-only" htmlFor={filterId}>
                            {t`Filter shortcuts`}
                        </label>
                        <Input
                            autoComplete="off"
                            id={filterId}
                            onChange={(event) => setQuery(event.target.value)}
                            // Enter filters nothing more; it must not submit the form. The Enter that picks an input method's word is left alone.
                            onKeyDown={(event) => {
                                if (isImeKey(event.nativeEvent)) {
                                    return;
                                }

                                if (event.key === "Enter") {
                                    event.preventDefault();
                                }
                            }}
                            placeholder={t`Filter shortcuts`}
                            type="search"
                            value={query}
                        />
                        <Table className="mt-3 table-fixed">
                            <TableHeader>
                                <TableRow className="hover:bg-transparent">
                                    <TableHead className="text-start" scope="col">{t`Command`}</TableHead>
                                    <TableHead className="w-36 text-start @lg:w-68" scope="col">{t`Keys`}</TableHead>
                                    <TableHead className="max-@2xl:hidden w-44 text-start" scope="col">{t`When`}</TableHead>
                                </TableRow>
                            </TableHeader>
                            {sections.map((section) => (
                                <TableBody key={section.group}>
                                    <TableRow className="hover:bg-transparent">
                                        <TableHead className="text-muted-foreground h-8 pt-3 text-start text-xs font-semibold" colSpan={3} scope="rowgroup">
                                            {groupLabels[section.group]}
                                        </TableHead>
                                    </TableRow>
                                    {section.rows.map((row) => (
                                        <TableRow className="hover:bg-transparent" data-slot="settings-row" key={row.id}>
                                            <TableCell className="align-top whitespace-normal">
                                                {row.editable ? (
                                                    <Label className="text-sm font-medium" htmlFor={row.editable}>
                                                        {row.label}
                                                    </Label>
                                                ) : (
                                                    <p className="text-sm font-medium">{row.label}</p>
                                                )}
                                                {row.editable && renderDescription(row.editable)}
                                                <p className="text-muted-foreground mt-1 text-xs @2xl:hidden">{t`When: ${row.when}`}</p>
                                            </TableCell>
                                            <TableCell className="align-top whitespace-normal">
                                                {row.editable ? renderRecorder(row.editable) : <FixedKeys keys={row.keys} />}
                                            </TableCell>
                                            <TableCell className="text-muted-foreground max-@2xl:hidden align-top text-xs whitespace-normal">
                                                {row.when}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            ))}
                        </Table>
                        <p className="text-muted-foreground text-sm" role="status">
                            {sections.length === 0 ? t`No shortcuts match "${query}".` : ""}
                        </p>
                    </div>

                    <div className="border-border/50 flex flex-wrap justify-end gap-2 border-t py-3">
                        <form.Subscribe selector={(state) => state.isSubmitting}>
                            {(isSubmitting) => (
                                <Button disabled={isSubmitting || isResetting} onClick={handleReset} type="button" variant="outline">
                                    {t`Reset to defaults`}
                                </Button>
                            )}
                        </form.Subscribe>
                        <form.Subscribe selector={saveStatus}>
                            {(status) => (
                                <Button disabled={status !== "ready" || isResetting} type="submit">
                                    {status === "saving" ? t`Saving...` : t`Save shortcuts`}
                                </Button>
                            )}
                        </form.Subscribe>
                    </div>
                </form>
            </form.AppForm>
        </SettingsCard>
    );
};

export default KeyboardShortcutsSettings;
