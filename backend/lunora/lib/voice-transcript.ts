/**
 * Whether a message part is the transcript of a voice note (`chat/lib/voice-note.ts` writes the mark). The words are what was heard, by
 * whoever spoke, so they count as an attached file's and not as typed by the person, also once the recording itself is left out.
 */
export const isVoiceTranscriptPart = (part: { providerOptions?: unknown; type?: unknown }): boolean =>
    part.type === "text" && (part.providerOptions as { neore?: { voiceTranscript?: unknown } } | undefined)?.neore?.voiceTranscript === true;
