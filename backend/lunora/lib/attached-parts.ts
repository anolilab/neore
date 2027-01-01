/**
 * Tells what was attached to a user message from what was typed, on a stored row and on the message a client shows. An edit replaces the
 * typed text and keeps the rest, so the server that keeps it and the box the text is edited in must split a message the same way. No
 * imports beyond the marks: the web app uses this too.
 */
import { isVoiceTranscriptPart } from "./voice-transcript";

export const ATTACHED_DOCUMENT_LABEL = "[Attached Document]";
export const DOCUMENT_LABEL_PREFIX = "[Document:";

/** A document label as it is stored (`documentTextPart`, messenger's `[Document: name]`): the whole line, closed. */
export const isDocumentLabelLine = (line: string): boolean => {
    const trimmed = line.trim();

    return (
        trimmed === ATTACHED_DOCUMENT_LABEL ||
        (trimmed.startsWith(`${DOCUMENT_LABEL_PREFIX} `) && trimmed.endsWith("]") && trimmed.length > DOCUMENT_LABEL_PREFIX.length + 2)
    );
};

/** A part as a stored row holds it (`providerOptions`) or as a client reads it (`providerMetadata`). */
interface Part {
    providerMetadata?: unknown;
    providerOptions?: unknown;
    text?: unknown;
    type?: unknown;
}

const marksOf = (part: Part): { providerOptions?: unknown; type?: unknown } => {
    return { providerOptions: part.providerOptions ?? part.providerMetadata, type: part.type };
};

interface NeoreMarks {
    appWritten?: unknown;
    fileOnlyPrompt?: unknown;
    outsideAgent?: unknown;
    pageContext?: unknown;
    placeholder?: unknown;
}

const neoreMarksOf = (part: Part): NeoreMarks => (marksOf(part).providerOptions as { neore?: NeoreMarks } | undefined)?.neore ?? {};

const isPagePart = (part: Part): boolean => Boolean(neoreMarksOf(part).pageContext);

/**
 * A text part the app wrote for the person: the file-only question (`fileOnlyPromptPart`) or the image request
 * (`imagePromptPart`), known by their tags, not their wording.
 */
export const isPlaceholderPart = (part: Part): boolean => {
    const { fileOnlyPrompt, placeholder } = neoreMarksOf(part);

    return fileOnlyPrompt === true || placeholder === true;
};

/** Whether one part is an outside agent's text (`outsideAgentTextPart`). */
export const isOutsideAgentPart = (part: Part): boolean => neoreMarksOf(part).outsideAgent === true;

/** Whether one part is text the app wrote (`appWrittenTextPart`). */
export const isAppWrittenPart = (part: Part): boolean => neoreMarksOf(part).appWritten === true;

/**
 * The parts of a user message that were attached (files, images, a document's text, a captured page, a recording's transcript) and the text
 * parts that were typed. A document's text is told by its label only in front of the typed text, where it is always put: a last text part
 * that opens like a label is what the person typed.
 */
export const splitAttachedParts = <P extends Part>(content: unknown): { attached: P[]; typed: P[] } => {
    const parts = Array.isArray(content) ? (content as P[]) : [];
    const isWords = (part: P): part is P & { text: string } =>
        part.type === "text" && typeof part.text === "string" && !isPagePart(part) && !isVoiceTranscriptPart(marksOf(part));
    const lastWords = parts.findLastIndex((part) => isWords(part));
    const isTyped = (part: P, index: number): boolean => isWords(part) && (index === lastWords || !isDocumentLabelLine(part.text.split("\n", 1)[0] ?? ""));

    return { attached: parts.filter((part, index) => !isTyped(part, index)), typed: parts.filter((part, index) => isTyped(part, index)) };
};

/** What was typed into a user message, to be edited: its text without anything attached. */
export const editableTextOf = (message: { parts?: unknown; text?: string }): string => {
    const { attached, typed } = splitAttachedParts<Part>(message.parts);

    return attached.length === 0 ? (message.text ?? "") : typed.map((part) => part.text as string).join("\n");
};
