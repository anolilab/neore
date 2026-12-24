/**
 * The pure rules of a sub-agent's question card: what the question is, what the person has picked and typed, and the
 * arguments `answerAskUser` takes. A single question sends `answer`; a card of several sends `answers`, one entry per
 * question in the model's order; dismissing sends `answer: null`, never both fields.
 */
import { ASK_USER_ANSWER_MAX } from "@neore/backend/ask-user-limits";

/** The question as the server lists it for a waiting sub-agent (the `question` of one request). */
export interface RawQuestion {
    choices?: string[];
    question?: string;
    questions?: { choices?: string[]; multiSelect?: boolean; question: string }[];
}

/** One question of a card, as shown. */
export interface QuestionView {
    choices: string[];
    isMultiSelect: boolean;
    question: string;
}

export type QuestionShape = { choices: string[]; kind: "single"; question: string } | { kind: "several"; questions: QuestionView[] };

/** What the person has picked and typed for one question. */
export interface QuestionDraft {
    note: string;
    selected: string[];
}

export const EMPTY_DRAFT: QuestionDraft = { note: "", selected: [] };

/** Non-blank choices, trimmed, each once, in the model's order. */
export const normalizeChoices = (choices: ReadonlyArray<string> | undefined): string[] => [
    ...new Set((choices ?? []).map((choice) => choice.trim()).filter((choice) => choice.length > 0)),
];

/** A card of several questions when the call carries usable ones; otherwise the single form. */
export const shapeOf = (raw: RawQuestion): QuestionShape => {
    const questions = (raw.questions ?? []).flatMap((entry) => {
        const question = entry.question.trim();

        return question.length > 0 ? [{ choices: normalizeChoices(entry.choices), isMultiSelect: entry.multiSelect === true, question }] : [];
    });

    if (questions.length > 0) {
        return { kind: "several", questions };
    }

    return { choices: normalizeChoices(raw.choices), kind: "single", question: (raw.question ?? "").trim() };
};

/** The picks after `choice` is pressed: a multi-select adds or removes it, a single-select replaces it (or clears it when pressed again). */
export const toggleChoice = (selected: ReadonlyArray<string>, choice: string, isMultiSelect: boolean): string[] => {
    if (isMultiSelect) {
        return selected.includes(choice) ? selected.filter((entry) => entry !== choice) : [...selected, choice];
    }

    return selected.includes(choice) ? [] : [choice];
};

/** A single-choice question counts as answered by a pick or a non-blank note; a multi-select one may go with nothing picked. */
export const isQuestionAnswered = (draft: QuestionDraft, isMultiSelect: boolean): boolean => isMultiSelect || draft.selected.length > 0 || draft.note.trim().length > 0;

export const areAllAnswered = (questions: ReadonlyArray<QuestionView>, drafts: ReadonlyArray<QuestionDraft | undefined>): boolean =>
    questions.every((entry, index) => isQuestionAnswered(drafts[index] ?? EMPTY_DRAFT, entry.isMultiSelect));

/** What `answerAskUser` takes besides the ids. */
export type AnswerFields = { answer: string | null } | { answers: { note?: string; selected: string[] }[] };

export type Reply = { answer: string; kind: "answer" } | { drafts: ReadonlyArray<QuestionDraft | undefined>; kind: "answers"; questions: ReadonlyArray<QuestionView> } | { kind: "dismiss" };

/** The fields of one reply, or `undefined` when there is nothing valid to send (a blank text, a card not fully answered). */
export const answerFieldsOf = (reply: Reply): AnswerFields | undefined => {
    if (reply.kind === "dismiss") {
        // eslint-disable-next-line unicorn/no-null -- the procedure's own value for "dismissed"
        return { answer: null };
    }

    if (reply.kind === "answer") {
        const answer = reply.answer.trim();

        return answer.length > 0 ? { answer: answer.slice(0, ASK_USER_ANSWER_MAX) } : undefined;
    }

    if (!areAllAnswered(reply.questions, reply.drafts)) {
        return undefined;
    }

    return {
        answers: reply.questions.map((_entry, index) => {
            const { note, selected } = reply.drafts[index] ?? EMPTY_DRAFT;
            const trimmed = note.trim().slice(0, ASK_USER_ANSWER_MAX);

            return { selected, ...trimmed.length > 0 && { note: trimmed } };
        }),
    };
};
