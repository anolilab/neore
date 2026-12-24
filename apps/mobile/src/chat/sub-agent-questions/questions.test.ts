import { ASK_USER_ANSWER_MAX } from "@neore/backend/ask-user-limits";
import { describe, expect, it } from "vitest";

import { answerFieldsOf, areAllAnswered, isQuestionAnswered, normalizeChoices, shapeOf, toggleChoice } from "./questions";
import { LOCALES, subAgentQuestionText } from "./text";

describe(shapeOf, () => {
    it("reads a single question with its choices, trimmed and once each", () => {
        expect(shapeOf({ choices: [" red ", "red", "", "blue"], question: " Which colour? " })).toStrictEqual({
            choices: ["red", "blue"],
            kind: "single",
            question: "Which colour?",
        });
    });

    it("reads a card of several questions, dropping blank ones", () => {
        const shape = shapeOf({
            question: "ignored",
            questions: [
                { choices: ["a", "b"], multiSelect: true, question: "First?" },
                { question: " ".repeat(3) },
                { question: "Second?" },
            ],
        });

        expect(shape).toStrictEqual({
            kind: "several",
            questions: [
                { choices: ["a", "b"], isMultiSelect: true, question: "First?" },
                { choices: [], isMultiSelect: false, question: "Second?" },
            ],
        });
    });

    it("falls back to the single form when no listed question is usable", () => {
        expect(shapeOf({ question: "Only one", questions: [{ question: "" }] })).toStrictEqual({ choices: [], kind: "single", question: "Only one" });
    });
});

describe(toggleChoice, () => {
    it("adds and removes in a multi-select", () => {
        expect(toggleChoice(["a"], "b", true)).toStrictEqual(["a", "b"]);
        expect(toggleChoice(["a", "b"], "a", true)).toStrictEqual(["b"]);
    });

    it("replaces in a single-select and clears when pressed again", () => {
        expect(toggleChoice(["a"], "b", false)).toStrictEqual(["b"]);
        expect(toggleChoice(["b"], "b", false)).toStrictEqual([]);
    });
});

describe(isQuestionAnswered, () => {
    it("needs a pick or a note unless several may be picked", () => {
        expect(isQuestionAnswered({ note: "  ", selected: [] }, false)).toBe(false);
        expect(isQuestionAnswered({ note: "x", selected: [] }, false)).toBe(true);
        expect(isQuestionAnswered({ note: "", selected: ["a"] }, false)).toBe(true);
        expect(isQuestionAnswered({ note: "", selected: [] }, true)).toBe(true);
    });

    it("holds a card back until every question is answered", () => {
        const questions = [
            { choices: ["a"], isMultiSelect: false, question: "One?" },
            { choices: ["b"], isMultiSelect: false, question: "Two?" },
        ];

        expect(areAllAnswered(questions, [{ note: "", selected: ["a"] }])).toBe(false);
        expect(areAllAnswered(questions, [{ note: "", selected: ["a"] }, { note: "later", selected: [] }])).toBe(true);
    });
});

describe(answerFieldsOf, () => {
    it("sends a typed answer as `answer`, trimmed and capped", () => {
        expect(answerFieldsOf({ answer: "  yes  ", kind: "answer" })).toStrictEqual({ answer: "yes" });
        expect(answerFieldsOf({ answer: "x".repeat(ASK_USER_ANSWER_MAX + 50), kind: "answer" })).toStrictEqual({ answer: "x".repeat(ASK_USER_ANSWER_MAX) });
    });

    it("sends nothing for a blank answer", () => {
        expect(answerFieldsOf({ answer: " ".repeat(3), kind: "answer" })).toBeUndefined();
    });

    it("dismisses with `answer: null` and never `answers`", () => {
        expect(answerFieldsOf({ kind: "dismiss" })).toStrictEqual({ answer: null });
    });

    it("sends a card as `answers`, one entry per question in order, with the note only when typed", () => {
        const questions = [
            { choices: ["a", "b"], isMultiSelect: true, question: "First?" },
            { choices: ["x"], isMultiSelect: false, question: "Second?" },
        ];

        expect(
            answerFieldsOf({
                drafts: [{ note: "", selected: ["a", "b"] }, { note: " because ", selected: [] }],
                kind: "answers",
                questions,
            }),
        ).toStrictEqual({ answers: [{ selected: ["a", "b"] }, { note: "because", selected: [] }] });
    });

    it("sends nothing for a card that is not fully answered", () => {
        const questions = [{ choices: ["x"], isMultiSelect: false, question: "Second?" }];

        expect(answerFieldsOf({ drafts: [], kind: "answers", questions })).toBeUndefined();
    });
});

describe(normalizeChoices, () => {
    it("is empty for no choices", () => {
        expect(normalizeChoices(undefined)).toStrictEqual([]);
    });
});

describe("the question words", () => {
    it("has every key in every locale, and fills a name slot where there is one", () => {
        const english = Object.keys(subAgentQuestionText("en")).toSorted((a, b) => a.localeCompare(b));

        for (const locale of LOCALES) {
            const text = subAgentQuestionText(locale);

            expect(Object.keys(text).toSorted((a, b) => a.localeCompare(b))).toStrictEqual(english);
            expect(text.headingOne).toContain("{name}");
            expect(text.headingMany).toContain("{name}");
        }
    });

    it("falls back to English for a language it has no table for", () => {
        expect(subAgentQuestionText("sw-KE").send).toBe("Send answer");
    });
});
