import { stripHiddenText } from "@neore/ai/utils";

/**
 * The suggested answers of an `askUser` call, as the model supplied them:
 * only non-blank strings, each once (a duplicate would render two identical
 * buttons with the same React key), trimmed, in the model's order.
 */
export const normalizeAskUserChoices = (choices: unknown): string[] => {
    if (!Array.isArray(choices)) {
        return [];
    }

    const seen = new Set<string>();

    for (const choice of choices) {
        if (typeof choice === "string" && choice.trim().length > 0) {
            seen.add(choice.trim());
        }
    }

    return [...seen];
};

/** One question of a multi-question `askUser` call, as the card shows it. */
export interface AskUserQuestionView {
    choices: string[];
    multiSelect: boolean;
    question: string;
}

/** What the person has picked and typed for one question. */
export interface AskUserQuestionDraft {
    note: string;
    selected: string[];
}

/**
 * The questions of a multi-question call, as the model supplied them: only entries with question text, each with its
 * normalized choices. `undefined` when the call is the single-question form (or carries no usable question), so the
 * card falls back to `question` + `choices` exactly as before.
 */
export const normalizeAskUserQuestions = (questions: unknown): AskUserQuestionView[] | undefined => {
    if (!Array.isArray(questions)) {
        return undefined;
    }

    const views = questions.flatMap((entry: unknown) => {
        const { choices, multiSelect, question } = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;

        return typeof question === "string" && question.trim().length > 0
            ? [{ choices: normalizeAskUserChoices(choices), multiSelect: multiSelect === true, question: question.trim() }]
            : [];
    });

    return views.length > 0 ? views : undefined;
};

/** The picks after the person toggles `choice`: a multi-select adds or removes it, a single-select replaces it (or clears it when picked again). */
export const toggleAskUserChoice = (selected: ReadonlyArray<string>, choice: string, multiSelect: boolean): string[] => {
    if (multiSelect) {
        return selected.includes(choice) ? selected.filter((entry) => entry !== choice) : [...selected, choice];
    }

    return selected.includes(choice) ? [] : [choice];
};

/**
 * A single-choice question counts as answered by a pick or a non-blank note. A multi-select one may go out with nothing
 * picked, so it always counts (the server accepts the empty list too: `resolveQuestionAnswers`).
 */
export const isAskUserQuestionAnswered = (draft: AskUserQuestionDraft, multiSelect: boolean): boolean =>
    multiSelect || draft.selected.length > 0 || draft.note.trim().length > 0;

/** The longest a question gets when it labels a typed answer outside the card. */
const QUESTION_LABEL_MAX = 60;

/** Punctuation a question label drops from its end, since a colon follows it. */
const LABEL_END_PUNCTUATION = new Set([" ", ".", ":", "：", "?", "？", "。"]);

const questionLabelOf = (question: string): string => {
    const [firstLine = ""] = question.split("\n", 1);
    const characters = [...firstLine.trim()];

    if (characters.length > QUESTION_LABEL_MAX) {
        return `${characters
            .slice(0, QUESTION_LABEL_MAX - 1)
            .join("")
            .trimEnd()}…`;
    }

    while (LABEL_END_PUNCTUATION.has(characters.at(-1) ?? "")) {
        characters.pop();
    }

    return characters.join("");
};

/**
 * What the person typed for a multi-question card, one answered question after another, each labelled with its question.
 * Picked choices are not typed text, so they are left out; empty when nothing was typed.
 */
export const askUserTypedNotes = (questions: ReadonlyArray<AskUserQuestionView>, drafts: ReadonlyArray<AskUserQuestionDraft | undefined>): string =>
    questions
        .flatMap((entry, index) => {
            const note = stripHiddenText(drafts[index]?.note ?? "").text.trim();

            return note ? [`${questionLabelOf(entry.question)}: ${note}`] : [];
        })
        .join("\n");
