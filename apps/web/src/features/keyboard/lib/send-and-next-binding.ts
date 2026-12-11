import { eventToShortcut } from "@neore/ui/utils/keyboard-shortcuts";

import type { SendBehavior } from "@/features/chat/thread/composer-tiptap/send-behavior";

import { shortcutIdentity } from "./shortcut-identity";

/** Cmd/Ctrl+Enter, the chord that sends in every send mode (`send-behavior.ts`) and the command's default. */
const MOD_ENTER = "ctrl+enter";

/** A chord as the editor sees it: Command and Control are one key (`eventToShortcut` spells both `ctrl`). */
const chordIdentity = (value: string): string => shortcutIdentity(value.toLowerCase().replaceAll(/\b(?:cmd|command|meta)\b/gu, "ctrl"));

/** Whether the binding is Cmd/Ctrl+Enter, the chord that sends from any send mode. */
export const isCommandOrCtrlEnter = (binding: string | undefined): boolean => binding !== undefined && chordIdentity(binding) === MOD_ENTER;

/**
 * The chord `composer.sendAndNextThread` answers to, or undefined while it is unbound. The stored default is Cmd/Ctrl+Enter, which
 * is only free while Enter sends: when Cmd/Ctrl+Enter is itself the send chord (the Ctrl/Cmd+Enter mode), or the way to send from
 * a mode that sends elsewhere, the command leaves it alone and stays unbound until the person records another chord.
 */
export const activeSendAndNextChord = (binding: string | undefined, sendBehavior: SendBehavior): string | undefined => {
    if (!binding?.trim()) {
        return undefined;
    }

    return sendBehavior !== "enter" && isCommandOrCtrlEnter(binding) ? undefined : binding;
};

/** Whether this key press is the command's chord, for the send setting as it is now. */
export const isSendAndNextChord = (event: KeyboardEvent, binding: string | undefined, sendBehavior: SendBehavior): boolean => {
    const chord = activeSendAndNextChord(binding, sendBehavior);

    return chord !== undefined && chordIdentity(eventToShortcut(event)) === chordIdentity(chord);
};
