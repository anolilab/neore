/**
 * Browser read-aloud via `speechSynthesis`: free, instant and never persisted.
 * Distinct from "Generate voice", which renders an audio file with a paid
 * registry TTS model. Only one message speaks at a time, so the id of the
 * speaking message lives in a module-level store. The action bar of every message
 * (`read-aloud-controls.tsx`) and the shortcut (`read-aloud-shortcut.tsx`) share it.
 */
import { stopReplySpeech } from "@/features/chat/voice-mode/speaker";

import { splitForSpeech, toSpeakableText } from "./read-aloud-text";

const speech: { heldByChat: boolean; speakingId: string | null } = { heldByChat: false, speakingId: null };
const listeners = new Set<() => void>();

const setSpeakingId = (id: string | null, heldByChat = false) => {
    speech.heldByChat = heldByChat;
    speech.speakingId = id;

    for (const listener of listeners) {
        listener();
    }
};

export const subscribeToReadAloud = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => {
        listeners.delete(listener);
    };
};

/** The id of the message being read, or `null`. */
export const readingMessageId = (): string | null => speech.speakingId;

/** Whether the open chat, not the message's row, decides when the reading ends (`ReadAloudOptions.heldByChat`). */
export const isReadingHeldByChat = (): boolean => speech.heldByChat;

export const isReadAloudSupported = (): boolean =>
    globalThis.window !== undefined && "speechSynthesis" in globalThis && "SpeechSynthesisUtterance" in globalThis;

export const stopReadingAloud = (): void => {
    if (isReadAloudSupported()) {
        globalThis.speechSynthesis.cancel();
    }

    setSpeakingId(null);
};

export interface ReadAloudOptions {
    /** Read on while the message's row is scrolled out of the windowed list. Whoever sets it stops the reading when the chat closes. */
    heldByChat?: boolean;
    /** Language of the message, when known; the browser's voice default otherwise. */
    lang?: string;
}

/** Reads `markdown` as message `id`, in place of whatever speaks now. False when nothing in it can be spoken (only code, for one). */
export const readAloud = (id: string, markdown: string, { heldByChat = false, lang }: ReadAloudOptions = {}): boolean => {
    const chunks = splitForSpeech(toSpeakableText(markdown));

    // A spoken reply (hands-free / auto-read, possibly TTS audio) stops too.
    stopReplySpeech();
    // `cancel()` fires `end`/`error` on the utterances it drops; the id guard below
    // keeps those from clearing the NEW speaking state.
    globalThis.speechSynthesis.cancel();

    if (chunks.length === 0) {
        setSpeakingId(null);

        return false;
    }

    setSpeakingId(id, heldByChat);

    chunks.forEach((chunk, index) => {
        const utterance = new SpeechSynthesisUtterance(chunk);

        if (lang) {
            utterance.lang = lang;
        }

        const finish = () => {
            if (speech.speakingId === id) {
                setSpeakingId(null);
            }
        };

        utterance.addEventListener("error", finish);

        if (index === chunks.length - 1) {
            utterance.addEventListener("end", finish);
        }

        globalThis.speechSynthesis.speak(utterance);
    });

    return true;
};
