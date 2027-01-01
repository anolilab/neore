/**
 * Whose a message is, and what stands for it in the list of the person's own messages. Read once from the parts the server serves, since
 * neither a shown row nor a saved one has them (`toRow` in `app/chat/[threadId].tsx`).
 */
import {
    DOCUMENT_LABEL_PREFIX,
    isAppWrittenPart,
    isDocumentLabelLine,
    isOutsideAgentPart,
    isPlaceholderPart,
    splitAttachedParts,
} from "@neore/backend/attached-parts";
import { GOAL_CONTINUATION_AGENT } from "@neore/backend/chat/goals";
import { isGuestTextPart } from "@neore/backend/guest-text";
import { notTypedMarksOfPart } from "@neore/backend/not-typed-text";
import { isViewersOwnMessage } from "@neore/chat-ui/utils/message-author";
import { promptOriginOf } from "@neore/chat-ui/utils/prompt-origin";

import type { ChatFile } from "../files/chat-files";
import { fileText } from "../files/text";
import { ownMessagesText } from "./text";

/** A text part of a message, as far as it is read here. The rules for parts that are none see the same shape. */
interface MessagePart {
    providerMetadata?: unknown;
    text?: unknown;
    type?: unknown;
}

export interface PromptMessage {
    agentName?: string;
    parts: ReadonlyArray<unknown>;
    role: string;
    status?: string;
    userId?: string;
}

/** The mark readers know a stored part, whose marks lie under `providerOptions`; a served one has them under `providerMetadata`. */
const asStored = ({ providerMetadata }: MessagePart): { providerOptions: unknown } => {
    return { providerOptions: providerMetadata };
};

/** Text the app wrote (a task's, a trigger's), an outside program sent (the public API), or a guest left as a note. */
const isOthersText = (part: MessagePart): boolean => isAppWrittenPart(part) || isOutsideAgentPart(part) || isGuestTextPart(asStored(part));

/**
 * Whether a message is the reader's own prompt: they sent it, and the words are not all someone or something else's. Not theirs are a
 * collaborator's, a guest's note, a goal's instruction, what an admin wrote as them, and what a schedule, a trigger, an API key or a run
 * nobody was there for sent.
 *
 * A draft that the app filled in and the person sent (a suggestion, a share) is theirs. So is a prompt a paired computer saved without
 * saying who typed it: an imported session holds only those. A file-event hook's prompt has the same mark, so it counts too.
 */
export const isOwnPrompt = (message: PromptMessage, readerId: string | undefined): boolean => {
    if (message.role !== "user" || message.agentName === GOAL_CONTINUATION_AGENT || !isViewersOwnMessage(message, readerId)) {
        return false;
    }

    const parts = message.parts as ReadonlyArray<MessagePart>;
    const texts = parts.filter((part) => part.type === "text");

    return (
        promptOriginOf(parts) === undefined
        && texts.every((part) => notTypedMarksOfPart(asStored(part)).impersonated !== true)
        && (texts.length === 0 || texts.some((part) => !isOthersText(part)))
    );
};

const wordsOf = (parts: ReadonlyArray<MessagePart>): string =>
    parts
        .map(({ text }) => text)
        .join("\n")
        .trim();

const fileLine = ({ isImage, isVoiceNote, name }: Pick<ChatFile, "isImage" | "isVoiceNote" | "name">): string => {
    const words = fileText();

    if (isVoiceNote === true) {
        return words.voiceNote;
    }

    return isImage ? words.image : `${words.file}: ${name}`;
};

/** The name of a document whose text was put into the message in the file's place (`documentTextPart`). */
const documentLine = ({ text }: MessagePart): string | undefined => {
    const [label = ""] = typeof text === "string" ? text.split("\n", 1) : [];

    if (!isDocumentLabelLine(label)) {
        return undefined;
    }

    const name = label.trim().startsWith(`${DOCUMENT_LABEL_PREFIX} `) ? label.trim().slice(DOCUMENT_LABEL_PREFIX.length + 1, -1) : undefined;

    return name === undefined ? fileText().file : fileLine({ isImage: false, name });
};

/** What the person typed, without what the server put beside it; for a message with no words of theirs, what it is. */
export const ownTextOf = ({ files, parts, voiceTranscript }: { files: ReadonlyArray<ChatFile>; parts: ReadonlyArray<unknown>; voiceTranscript: string | undefined }): string => {
    const { attached, typed } = splitAttachedParts<MessagePart>(parts);
    const words = wordsOf(typed.filter((part) => !isPlaceholderPart(part)));

    if (words !== "") {
        return words;
    }

    if (voiceTranscript !== undefined) {
        return `${fileText().voiceNote}: ${voiceTranscript}`;
    }

    const lines = new Set([...attached.map((part) => documentLine(part)).filter((line) => line !== undefined), ...files.map((file) => fileLine(file))]);

    if (lines.size > 0) {
        return [...lines].join(", ");
    }

    // An image asked for with no words of its own has only the app's.
    return attached.length > 0 ? ownMessagesText().attachment : wordsOf(typed);
};
