/**
 * A voice note: a recording attached to a message, with its transcript beside it.
 *
 * The transcript is an ordinary text part with a mark, so whatever reads, masks, checks, copies, exports or deletes a message's text
 * treats it as that, and it always goes to the model. The recording goes beside it only to a model that hears, so a chat can move to
 * another model, or to a backup in the middle of a run, and nothing is refused.
 */
import { MODEL_LOOKUP } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";

import { type NotTypedMarks, statelessPrompt, withNotTypedMarks } from "../../lib/not-typed-text";
import { isVoiceTranscriptPart } from "../../lib/voice-transcript";

/** The most characters a transcript may hold: well past what is said in the longest note, and no way to send a document. */
const MAX_VOICE_TRANSCRIPT_CHARS = 10_000;

/** What a model reads in place of a recording it is not sent and that has no transcript. */
export const UNHEARD_VOICE_NOTE = "[Voice note: the recording is not included here, and it has no transcript]";

/** A part of a message, as stored rows, AI SDK messages and a model prompt all hold it. */
interface Part {
    mediaType?: unknown;
    providerOptions?: unknown;
    text?: unknown;
    type: string;
}

export const voiceTranscriptPart = (text: string): { providerOptions: { neore: { voiceTranscript: true } }; text: string; type: "text" } => {
    return { providerOptions: { neore: { voiceTranscript: true } }, text, type: "text" };
};

/** The transcript a request carries, without characters that render as nothing; `undefined` for none, `null` for one that is refused. */
export const parseVoiceTranscript = (value: unknown): string | null | undefined => {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "string" || value.length > MAX_VOICE_TRANSCRIPT_CHARS) {
        return null;
    }

    return stripHiddenText(value).text.trim() || undefined;
};

export const isRecording = (part: Part): boolean => part.type === "file" && typeof part.mediaType === "string" && part.mediaType.startsWith("audio/");

const partsOf = (content: unknown): Part[] => (Array.isArray(content) ? (content as Part[]) : []);

/** The transcript a stored message holds, so an edit that keeps the recording keeps its words. */
export const storedTranscriptOf = (content: unknown): string | undefined =>
    partsOf(content).find((part) => isVoiceTranscriptPart(part))?.text as string | undefined;

export const recordingsIn = (content: unknown): Part[] => partsOf(content).filter((part) => isRecording(part));

/** What a run that sends text only says of a message's voice note: its transcript, or that it has none; `undefined` without a note. */
export const voiceNoteTextOf = (content: unknown): string | undefined =>
    storedTranscriptOf(content) ?? (recordingsIn(content).length > 0 ? UNHEARD_VOICE_NOTE : undefined);

/** A message's text without its voice note's transcript. */
export const textBesideNote = (content: unknown): string =>
    partsOf(content)
        .flatMap((part) => (part.type === "text" && typeof part.text === "string" && !isVoiceTranscriptPart(part) ? [part.text] : []))
        .join(" ");

/** `statelessPrompt` for a message with a voice note: what the note says stays a part of its own, so it still counts as attached. */
export const statelessPromptWithNote = (text: string, marks: NotTypedMarks, noteText: string | undefined) => {
    if (noteText === undefined) {
        return statelessPrompt(text, marks);
    }

    const parts = [...(text === "" ? [] : [{ text, type: "text" as const }]), voiceTranscriptPart(noteText)];

    return [{ content: parts.map((part) => withNotTypedMarks(part, marks)), role: "user" as const }];
};

/** Whether a model takes recordings. A custom endpoint is not in the registry, so it reads the transcript. */
export const hearsVoiceNotes = (modelId: string): boolean => MODEL_LOOKUP.get(modelId)?.supportsAudioInput === true;

/** A user message's content without its recordings; one that has no transcript leaves a line saying so. */
export const withoutRecordings = <P extends Part>(content: P[]): (P | { text: string; type: "text" })[] => {
    const read = content.filter((part) => !isRecording(part));

    return read.length === content.length || content.some((part) => isVoiceTranscriptPart(part)) ? read : [...read, voiceTranscriptPart(UNHEARD_VOICE_NOTE)];
};

/**
 * The messages with only the recording a model is to hear: the newest one for a model that hears, none for any other. A recording
 * weighs megabytes and would be sent again on every turn, so an older note is its transcript.
 */
export const withVoiceNotesFor = <M extends { content: unknown; role: string }>(messages: M[], isHearing: boolean): M[] => {
    const holdsRecording = (message: M): boolean => message.role === "user" && partsOf(message.content).some((part) => isRecording(part));
    const newest = messages.findLastIndex((message) => holdsRecording(message));

    if (newest === -1) {
        return messages;
    }

    return messages.map((message, index) =>
        holdsRecording(message) && !(isHearing && index === newest) ? { ...message, content: withoutRecordings(partsOf(message.content)) } : message,
    );
};
