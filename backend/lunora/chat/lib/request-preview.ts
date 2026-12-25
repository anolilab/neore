/**
 * The short text a waiting chat's sidebar row shows for a question the assistant asked (`askUser`), kept on that request's
 * `toolApprovalRuns` row. Only a question gets one: a tool approval, a requested secret and a connector sign-in never do, so no tool
 * name or argument is ever stored here.
 */
import { holdsSensitiveMarker } from "./sensitive-terms";

/** The longest preview, in UTF-16 code units (the unit `v.string().max` counts). */
export const QUESTION_PREVIEW_MAX = 200;

interface QuestionLike {
    question?: unknown;
    questions?: unknown;
}

const firstQuestionOf = (input: unknown): string | undefined => {
    if (input === null || typeof input !== "object") {
        return undefined;
    }

    const { question, questions } = input as QuestionLike;

    if (typeof question === "string") {
        return question;
    }

    if (Array.isArray(questions)) {
        const [first] = questions as unknown[];
        const text = first !== null && typeof first === "object" ? (first as QuestionLike).question : undefined;

        return typeof text === "string" ? text : undefined;
    }

    return undefined;
};

/**
 * The first question of an `askUser` call's input, white space collapsed and cut to `QUESTION_PREVIEW_MAX` without splitting a
 * surrogate pair. `undefined` when there is no text, or when it holds a sensitive-term marker: tool inputs keep their
 * placeholders, so the text is not the person's to read from a list.
 */
export const questionPreviewOf = (input: unknown): string | undefined => {
    const question = firstQuestionOf(input);

    if (question === undefined || holdsSensitiveMarker(question)) {
        return undefined;
    }

    const text = question.replaceAll(/\s+/gu, " ").trim();

    if (text === "") {
        return undefined;
    }

    if (text.length <= QUESTION_PREVIEW_MAX) {
        return text;
    }

    // A code point past the basic plane that starts before the cut ends after it: cut ahead of it, not through it.
    const end = (text.codePointAt(QUESTION_PREVIEW_MAX - 1) ?? 0) > 0xff_ff ? QUESTION_PREVIEW_MAX - 1 : QUESTION_PREVIEW_MAX;

    return text.slice(0, end).trimEnd();
};

interface SavedPart {
    approvalId?: string;
    input?: unknown;
    toolCallId?: string;
    toolName?: string;
    type?: string;
}

type SavedMessages = ReadonlyArray<{ message?: { content?: unknown; role?: string } }> | undefined;

/** The saved parts of the run's assistant messages, in order. */
const assistantParts = (savedMessages: SavedMessages): SavedPart[] =>
    (savedMessages ?? []).flatMap((saved) => {
        const content = saved.message?.role === "assistant" ? saved.message.content : undefined;

        return Array.isArray(content) ? (content as SavedPart[]) : [];
    });

/**
 * The previews of the `askUser` requests among a run's saved messages, one per approval id: the same calls
 * `collectAskUserApprovalIds` finds, read through their input. A question with no usable text has no entry.
 */
export const collectQuestionPreviews = (savedMessages: SavedMessages, askUserToolName: string): { approvalId: string; preview: string }[] => {
    const parts = assistantParts(savedMessages);
    const inputs = new Map(
        parts.flatMap((part) =>
            part.type === "tool-call" && part.toolName === askUserToolName && part.toolCallId ? [[part.toolCallId, part.input] as const] : [],
        ),
    );
    const found = new Map<string, string>();

    for (const part of parts) {
        if (part.type !== "tool-approval-request" || !part.approvalId || !part.toolCallId || found.has(part.approvalId)) {
            continue;
        }

        const preview = inputs.has(part.toolCallId) ? questionPreviewOf(inputs.get(part.toolCallId)) : undefined;

        if (preview !== undefined) {
            found.set(part.approvalId, preview);
        }
    }

    return [...found].map(([approvalId, preview]) => {
        return { approvalId, preview };
    });
};
