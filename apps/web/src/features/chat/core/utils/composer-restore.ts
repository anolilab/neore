/**
 * "Restore to input" — puts a sent user message's text and attachments back
 * into the composer so it can be edited and sent as a NEW message (unlike
 * "Edit", which rewrites history).
 *
 * The message action lives in the thread, the upload pipeline in the composer,
 * and neither is a child of the other, so the request crosses a typed request
 * channel (`core/stores/request-channel-store.ts`).
 */

import { VOICE_NOTE_MIME_TYPE } from "@neore/backend/document-limits";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { getTypedUserText, getVoiceTranscript } from "@neore/chat-ui/utils/voice-transcript";

import { createRequestChannel } from "@/features/chat/core/stores/request-channel-store";
import type { FileQuoteSource } from "@/features/chat/files/file-quote";

export interface ComposerRestoreFile {
    filename?: string;
    mediaType: string;
    url: string;
    /** What a voice note says, so the recording comes back with its words. */
    voiceTranscript?: string;
}

export interface ComposerRestorePayload {
    /** Add to what is typed instead of replacing it: text that arrives from outside (dictation) must not cost the user their unsent message. */
    append?: boolean;
    /** The text was not typed by the owner (`draft-origin.ts`): the draft it lands in is marked. */
    draftFrom?: DraftFrom;
    files: ComposerRestoreFile[];

    /**
     * Called by the composer that decides a quote request: true once the quote is in its draft (or already was), false when it refused
     * it. Not called while no composer has taken the request, so a sender must not tell the person anything is done before it is.
     */
    onQuoted?: (added: boolean) => void;

    /**
     * A quoted reply, added as a quote chip linked to the reply (`text` is then unused). With `file` it is lines of a file the person
     * selected in the Files view (`messageId` is then empty): only the coding-agent composer of that thread takes it. `fileText` marks a
     * selection from a prompt that quotes lines of a file: it is those lines too, and is kept out of analytics capture and the cloud composer.
     */
    quote?: { file?: FileQuoteSource; fileText?: boolean; messageId: string; text: string };
    text: string;
}

/** Whether the request quotes lines of a file, or of a prompt that did: such a request is never taken by the cloud composer, whose draft is stored and synced. */
export const isFileQuoteRequest = (payload: ComposerRestorePayload): boolean => payload.quote?.file !== undefined || payload.quote?.fileText === true;

/** What the cloud composer takes from the channel: anything but lines of a file, which only a coding-agent composer takes (`onComposerRestore`'s filter). */
export const takenByCloudComposer = (payload: ComposerRestorePayload): boolean => !isFileQuoteRequest(payload);

/** The composer text after a restore request: the request's text, or the typed text with it added after `separator` (a new line). */
export const textAfterRestore = (current: string, { append, text }: ComposerRestorePayload, separator = "\n"): string =>
    append === true && current.trim() !== "" ? `${current.trimEnd()}${separator}${text}` : text;

interface RestorableMessage {
    parts: ReadonlyArray<{ filename?: string; mediaType?: string; providerMetadata?: unknown; text?: string; type: string; url?: string }>;
    text?: string;
}

const DATA_URL_PATTERN = /^data:([^;,]*)(?:;[^;,]*)*?(;base64)?,(.*)$/s;

export const extractComposerRestorePayload = (message: RestorableMessage): ComposerRestorePayload => {
    const files: ComposerRestoreFile[] = [];
    // Empty for a note without one, which is a note all the same.
    let voiceTranscript = getVoiceTranscript(message.parts) ?? "";

    for (const part of message.parts) {
        if (part.type !== "file" || !part.url) {
            continue;
        }

        const isNote = part.mediaType === VOICE_NOTE_MIME_TYPE;

        files.push({
            filename: part.filename,
            mediaType: part.mediaType || "application/octet-stream",
            url: part.url,
            ...(isNote && { voiceTranscript }),
        });

        // One text holds the words of all of a message's notes, so only the first brings it back.
        voiceTranscript = isNote ? "" : voiceTranscript;
    }

    // Only what the user typed: an attached web page (a marked text part) is
    // not composer text, and pasting its wrapped JSON back would be wrong.
    return { files, text: getTypedUserText({ parts: [...message.parts], text: message.text }) };
};

const EXTENSION_BY_MEDIA_TYPE: Record<string, string> = {
    "application/pdf": "pdf",
    "image/gif": "gif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "text/markdown": "md",
    "text/plain": "txt",
};

export const restoreFileName = (file: ComposerRestoreFile, index: number): string => {
    if (file.filename) {
        return file.filename;
    }

    const extension = EXTENSION_BY_MEDIA_TYPE[file.mediaType] ?? file.mediaType.split("/", 2)[1]?.replaceAll(/[^a-z0-9]/gi, "") ?? "bin";

    return `attachment-${index + 1}.${extension || "bin"}`;
};

/**
 * Decodes a `data:` URL without `fetch` — the app's CSP `connect-src` does not
 * list `data:`, so fetching one is blocked. Returns `null` for anything else.
 */
export const decodeDataUrl = (url: string): Blob | null => {
    const match = DATA_URL_PATTERN.exec(url);

    if (!match) {
        return null;
    }

    const [, mediaType, base64, data = ""] = match;

    if (base64) {
        const binary = atob(data);
        const bytes = new Uint8Array(binary.length);

        for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.codePointAt(index) ?? 0;
        }

        return new Blob([bytes], { type: mediaType || "application/octet-stream" });
    }

    return new Blob([decodeURIComponent(data)], { type: mediaType || "text/plain" });
};

/** Loads a restorable file as a `File` the composer's upload pipeline can take. */
export const loadRestoreFile = async (file: ComposerRestoreFile, index: number): Promise<File> => {
    const name = restoreFileName(file, index);
    let blob = decodeDataUrl(file.url);

    if (!blob) {
        const response = await fetch(file.url);

        if (!response.ok) {
            await response.body?.cancel();

            throw new Error(`Failed to load ${name}: HTTP ${response.status}`);
        }

        blob = await response.blob();
    }

    return new File([blob], name, { type: file.mediaType || blob.type });
};

const composerRestoreChannel = createRequestChannel<ComposerRestorePayload>();

export const requestComposerRestore = (payload: ComposerRestorePayload): void => {
    composerRestoreChannel.request(payload);
};

/**
 * Subscribes to restore requests — including one made before the composer
 * mounted — and returns the unsubscribe function. A request `accepts` refuses stays pending for another composer: the coding-agent
 * composer takes quotes only, so a restore of a message's text still waits for the cloud composer.
 */
export const onComposerRestore = (handler: (payload: ComposerRestorePayload) => void, accepts?: (payload: ComposerRestorePayload) => boolean): (() => void) =>
    composerRestoreChannel.consume(handler, accepts);
