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

const isPagePart = (part: Part): boolean => Boolean((marksOf(part).providerOptions as { neore?: { pageContext?: unknown } } | undefined)?.neore?.pageContext);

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
