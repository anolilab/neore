/**
 * A voice note: a recording attached to a message, with its transcript beside it.
 *
 * The transcript is an ordinary text part with a mark, so whatever reads, masks, copies, exports or deletes a message's text treats
 * it as that. What a model is sent is decided per call ({@link withVoiceNotesFor}): one that hears gets the recording, any other
 * the transcript, so a chat can move to another model, or to a backup in the middle of a run, and nothing is refused.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";

/** The most characters a transcript may hold: well past what is said in the longest note, and no way to send a document. */
const MAX_VOICE_TRANSCRIPT_CHARS = 10_000;

/** What a model that cannot hear reads in place of a note that has no transcript. */
export const UNHEARD_VOICE_NOTE = "[Voice note: it has no transcript, and this model cannot listen to recordings]";

type Prompt = LanguageModelV3CallOptions["prompt"];
type UserPart = Extract<Prompt[number], { role: "user" }>["content"][number];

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

const isTranscript = (part: UserPart): boolean =>
    part.type === "text" && (part.providerOptions?.neore as { voiceTranscript?: unknown } | undefined)?.voiceTranscript === true;

const isRecording = (part: UserPart): boolean => part.type === "file" && part.mediaType.startsWith("audio/");

/** Whether a model takes recordings. A custom endpoint is not in the registry, so it reads the transcript. */
export const hearsVoiceNotes = (modelId: string): boolean => MODEL_LOOKUP.get(modelId)?.supportsAudioInput === true;

const withoutRecordings = (content: UserPart[]): UserPart[] => {
    const read = content.filter((part) => !isRecording(part));

    return content.some((part) => isTranscript(part)) ? read : [...read, { text: UNHEARD_VOICE_NOTE, type: "text" }];
};

/**
 * The call as this model can take it. One that hears gets the recording of the newest message that has one, without its transcript;
 * an older note is sent as its transcript, since a recording weighs megabytes and would be sent again on every turn.
 */
export const withVoiceNotesFor = (options: LanguageModelV3CallOptions, isHearing: boolean): LanguageModelV3CallOptions => {
    const newest = options.prompt.findLastIndex((message) => message.role === "user" && message.content.some((part) => isRecording(part)));

    if (newest === -1) {
        return options;
    }

    return {
        ...options,
        prompt: options.prompt.map((message, index) => {
            if (message.role !== "user" || message.content.every((part) => !isRecording(part))) {
                return message;
            }

            return {
                ...message,
                content: isHearing && index === newest ? message.content.filter((part) => !isTranscript(part)) : withoutRecordings(message.content),
            };
        }),
    };
};
