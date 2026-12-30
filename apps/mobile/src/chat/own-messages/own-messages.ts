/** The person's own messages of a chat as its list shows them: one or two lines each, or what the message is when it has no words. */
import { toPromptPreview } from "@neore/chat-ui/utils/prompt-preview";

import type { ShownRow } from "../chunk-batcher";
import type { ChatFile } from "../files/chat-files";
import { fileText } from "../files/text";
import { ATTACHMENT_LABEL } from "../message-parts";
import { ownMessagesText } from "./text";

/** About two lines of a phone, and as much as a screen reader should say of a message it goes to. */
const PREVIEW_CHARS = 120;

export interface OwnMessage {
    id: string;
    preview: string;
}

const fileLine = ({ isImage, isVoiceNote, name }: ChatFile): string => {
    const words = fileText();

    if (isVoiceNote === true) {
        return words.voiceNote;
    }

    return isImage ? words.image : `${words.file}: ${name}`;
};

/** What stands for one message. A saved copy holds no files, only a label in its text for each. */
export const previewOf = ({ files = [], shareText, text, voiceTranscript }: ShownRow): string => {
    // What was typed: `shareText` leaves out a page attached to the message, and holds a voice note's words, which are told apart below.
    const typed = toPromptPreview((voiceTranscript === undefined ? shareText : text).replaceAll(ATTACHMENT_LABEL, " "), PREVIEW_CHARS);

    if (typed !== "") {
        return typed;
    }

    const heard = voiceTranscript === undefined ? "" : toPromptPreview(voiceTranscript, PREVIEW_CHARS);
    const [first, ...others] = [...new Set(files.map((file) => fileLine(file)))];

    if (heard !== "") {
        return `${fileText().voiceNote}: ${heard}`;
    }

    return first === undefined ? ownMessagesText().attachment : [first, ...others].join(", ");
};

export const ownIdsOf = (rows: ReadonlyArray<ShownRow>): string[] => rows.filter((row) => row.isOwn === true).map((row) => row.id);

export const ownMessagesOf = (rows: ReadonlyArray<ShownRow>): OwnMessage[] =>
    rows
        .filter((row) => row.isOwn === true)
        .map((row) => {
            return { id: row.id, preview: previewOf(row) };
        });
