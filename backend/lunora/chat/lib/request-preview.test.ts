/**
 * The text a waiting chat's row shows for a question (`questionPreviewOf`) and which saved requests get one.
 */
import { describe, expect, it } from "vitest";

import { collectQuestionPreviews, QUESTION_PREVIEW_MAX, questionPreviewOf } from "./request-preview";

describe("questionPreviewOf", () => {
    it("is the question of a single-question call, or the first of several, with white space collapsed", () => {
        expect(questionPreviewOf({ question: "  Which\n\n region   do you want?\t" })).toBe("Which region do you want?");
        expect(questionPreviewOf({ questions: [{ question: "First?" }, { question: "Second?" }] })).toBe("First?");
    });

    it("has no preview without question text", () => {
        expect(questionPreviewOf(undefined)).toBeUndefined();
        expect(questionPreviewOf({})).toBeUndefined();
        expect(questionPreviewOf({ question: " \n " })).toBeUndefined();
        expect(questionPreviewOf({ questions: [] })).toBeUndefined();
    });

    it("cuts a long question to the limit", () => {
        expect(questionPreviewOf({ question: "a".repeat(1000) })).toBe("a".repeat(QUESTION_PREVIEW_MAX));
    });

    it("never cuts a surrogate pair in two", () => {
        const preview = questionPreviewOf({ question: `${"a".repeat(QUESTION_PREVIEW_MAX - 1)}😀 and more` });

        expect(preview).toBe("a".repeat(QUESTION_PREVIEW_MAX - 1));
        expect(questionPreviewOf({ question: `${"a".repeat(QUESTION_PREVIEW_MAX - 2)}😀` })).toBe(`${"a".repeat(QUESTION_PREVIEW_MAX - 2)}😀`);
    });

    it("has none when the text holds a sensitive-term placeholder, wherever it sits", () => {
        expect(questionPreviewOf({ question: "Should I email ⟦N1a2b3c4d⟧ today?" })).toBeUndefined();
        expect(questionPreviewOf({ question: `${"a".repeat(QUESTION_PREVIEW_MAX + 50)} ⟦N1a2b3c4d⟧` })).toBeUndefined();
        expect(questionPreviewOf({ questions: [{ question: "⟦N1a2b3c4d⟧?" }, { question: "Plain?" }] })).toBeUndefined();
    });
});

describe("collectQuestionPreviews", () => {
    const assistant = (parts: unknown[]) => {
        return { message: { content: parts, role: "assistant" } };
    };

    it("covers the askUser calls that wait, and no other tool", () => {
        const saved = [
            assistant([
                { input: { question: "Which one?" }, toolCallId: "c1", toolName: "askUser", type: "tool-call" },
                { approvalId: "a1", toolCallId: "c1", type: "tool-approval-request" },
                { input: { path: "/secret/file" }, toolCallId: "c2", toolName: "mcp_Files__delete", type: "tool-call" },
                { approvalId: "a2", toolCallId: "c2", type: "tool-approval-request" },
                { input: { question: "No request yet" }, toolCallId: "c3", toolName: "askUser", type: "tool-call" },
            ]),
        ];

        expect(collectQuestionPreviews(saved, "askUser")).toEqual([{ approvalId: "a1", preview: "Which one?" }]);
    });
});
