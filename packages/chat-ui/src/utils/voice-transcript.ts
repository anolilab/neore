import { getVisibleUserText } from "./page-context";

/**
 * What a voice note says. The backend stores it as a text part beside the recording, marked `providerMetadata.neore.voiceTranscript`
 * (`backend/lunora/chat/lib/voice-note.ts`), so it is part of the message but was heard, not typed.
 */
interface PartLike {
    providerMetadata?: unknown;
    text?: unknown;
    type: string;
}

export const isVoiceTranscript = (part: PartLike): boolean =>
    part.type === "text" && (part.providerMetadata as { neore?: { voiceTranscript?: unknown } } | undefined)?.neore?.voiceTranscript === true;

/** The words of a message's voice note, or `undefined` for a message without one. */
export const getVoiceTranscript = (parts: ReadonlyArray<PartLike>): string | undefined => {
    const text = parts.find((part) => isVoiceTranscript(part))?.text;

    return typeof text === "string" ? text : undefined;
};

/** What the person typed: `getVisibleUserText` without a voice note's words. For whatever puts a message's text back into an editor. */
export const getTypedUserText = (message: { parts: PartLike[]; text?: string }): string => {
    if (getVoiceTranscript(message.parts) === undefined) {
        return getVisibleUserText(message);
    }

    // Without `text`, which joins every text part, the words included.
    return getVisibleUserText({ parts: message.parts.filter((part) => !isVoiceTranscript(part)) });
};
