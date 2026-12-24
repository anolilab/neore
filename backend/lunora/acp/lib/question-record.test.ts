import { describe, expect, it } from "vitest";

import type { HostQuestionField } from "./question-answers";
import { QUESTION_MAX_CHOICES, QUESTION_MAX_FIELDS, QUESTIONS_PER_REPLY_MAX, QUESTIONS_SAVED_MAX_CHARS } from "./question-limits";
import { questionPauseId } from "./question-pause";
import type { TurnQuestion } from "./question-record";
import { questionSlotsAfter, readTurnQuestions, savedQuestionsOf } from "./question-record";

const FIELD: HostQuestionField = { id: "f0", kind: "text", label: "Branch", required: true };
const ask = (requestId: string, fields = [FIELD]) => {
    return { fields, kind: "question_request" as const, message: "Which?", requestId };
};

describe("the slots of a turn's questions", () => {
    it("name the chunk that asked and the one that ended each", () => {
        const asked = questionSlotsAfter(undefined, [], ask("q1"), 3);
        const ended = questionSlotsAfter(asked, [questionPauseId(3, "q1")], { kind: "question_resolved", requestId: "q1" }, 9000);

        expect(ended).toEqual([{ asked: 3, ended: 9000 }]);
        expect(questionSlotsAfter(ended, [], { kind: "question_refused" }, 9001)).toEqual([{ asked: 3, ended: 9000 }, { asked: 9001 }]);
    });

    it("keep one slot for a request repeated while it waits, and a new one for an id used again", () => {
        const first = questionSlotsAfter(undefined, [], ask("q1"), 0);

        expect(questionSlotsAfter(first, [questionPauseId(0, "q1")], ask("q1"), 1)).toBe(first);

        const ended = questionSlotsAfter(first, [questionPauseId(0, "q1")], { kind: "question_resolved", requestId: "q1" }, 2);
        const again = questionSlotsAfter(ended, [], ask("q1"), 3);

        expect(questionSlotsAfter(again, [questionPauseId(3, "q1")], { kind: "question_resolved", requestId: "q1" }, 4)).toEqual([
            { asked: 0, ended: 2 },
            { asked: 3, ended: 4 },
        ]);
    });

    it("are the same array for every other event, and stop at the most a reply keeps", () => {
        const full = Array.from({ length: QUESTIONS_PER_REPLY_MAX }, (_, asked) => {
            return { asked };
        });

        expect(questionSlotsAfter(full, [], { kind: "text" }, 50)).toBe(full);
        expect(questionSlotsAfter(full, [], ask("late"), 50)).toBe(full);
    });
});

describe("a turn's questions at its end", () => {
    it("are read by slot alone, however far apart the two chunks are", async () => {
        const chunks = new Map<number, unknown>([
            [1, ask("q1")],
            [90_000, { answers: [{ id: "f0", value: "main" }], kind: "question_resolved", outcome: "answered", requestId: "q1" }],
        ]);
        const read: number[] = [];
        const db = {
            persistentChunks: {
                findFirst: async ({ where }: { where: { seq: number } }) => {
                    read.push(where.seq);

                    return { event: chunks.get(where.seq) };
                },
            },
        };
        const questions = await readTurnQuestions({ db } as never, { _id: "s" as never, hostQuestionSlots: [{ asked: 1, ended: 90_000 }] });

        expect(read).toEqual([1, 90_000]);
        expect(savedQuestionsOf(questions)).toEqual([
            { answers: [{ note: "main", question: "Branch", selected: [] }], message: "Which?", requestId: "q1", state: "answered" },
        ]);
    });
});

describe("the saved record", () => {
    it("keeps a number as a value, which the reader's language words", () => {
        const field: HostQuestionField = { id: "f0", kind: "number", label: "Ratio", required: true };
        const question: TurnQuestion = { ask: ask("q1", [field]), end: { answers: [{ id: "f0", value: 1.5 }], outcome: "answered" }, seq: 0 };

        expect(savedQuestionsOf([question])[0]?.answers).toEqual([{ question: "Ratio", selected: [], value: 1.5 }]);
    });

    it("keeps every question, without its answers where they do not fit", () => {
        const fields = Array.from({ length: QUESTION_MAX_FIELDS }, (_, index): HostQuestionField => {
            return {
                choices: Array.from({ length: QUESTION_MAX_CHOICES }, (_unused, choice) => `${String(choice)}`.padEnd(200, "x")),
                id: `f${String(index)}`,
                kind: "multi_choice",
                label: `L${String(index)}`,
                required: false,
            };
        });
        const all = Array.from({ length: QUESTION_MAX_CHOICES }, (_, index) => index);
        const huge: TurnQuestion = {
            ask: ask("huge", fields),
            end: {
                answers: fields.map((field) => {
                    return { id: field.id, value: all };
                }),
                outcome: "answered",
            },
            seq: 0,
        };
        const small: TurnQuestion = { ask: ask("small"), end: { answers: [{ id: "f0", value: "main" }], outcome: "answered" }, seq: 1 };
        const saved = savedQuestionsOf([huge, small]);

        expect(saved).toEqual([
            { message: "Which?", requestId: "huge", state: "answered" },
            { answers: [{ note: "main", question: "Branch", selected: [] }], message: "Which?", requestId: "small", state: "answered" },
        ]);
        expect(JSON.stringify(saved).length).toBeLessThan(QUESTIONS_SAVED_MAX_CHARS);
    });
});
