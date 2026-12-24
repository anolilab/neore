import { describe, expect, it } from "vitest";

import { validateAnswers, type HostQuestionField } from "./question-answers";
import { QUESTION_TEXT_ANSWER_MAX } from "./question-limits";

describe("validateAnswers", () => {
    const text = (extra: Partial<HostQuestionField> = {}): HostQuestionField => {
        return { id: "f0", kind: "text", label: "A", required: false, ...extra };
    };
    const code = (field: HostQuestionField, value: unknown) => {
        const result = validateAnswers([field], [{ id: "f0", value: value as never }]);

        return result.ok ? "ok" : result.problem.code;
    };

    // The rows of the computer's own rules (`acp_question.rs`), kept in step by hand.
    it.each([
        ["email", "ada@example.com", "ok"],
        ["email", "a@b.c", "ok"],
        ["email", "a@b..c", "ok"],
        ["email", "ada", "wrong_format"],
        ["email", "a@b", "wrong_format"],
        ["email", "a@b.c.", "wrong_format"],
        ["email", "a@.b.c", "wrong_format"],
        ["email", "@b.c", "wrong_format"],
        ["email", "a@@b.c", "wrong_format"],
        ["email", "a@b@c.d", "wrong_format"],
        ["email", "a b@c.d", "wrong_format"],
        ["email", "a@b.c\u{85}", "wrong_format"],
        ["email", "a@b.c\u{FEFF}", "ok"],
        ["uri", "https://example.com/x", "ok"],
        ["uri", "urn:isbn:1", "ok"],
        ["uri", "x+y.z-w:v", "ok"],
        ["uri", "not a uri", "wrong_format"],
        ["uri", "mailto:", "wrong_format"],
        ["uri", "urn:", "wrong_format"],
        ["uri", ":x", "wrong_format"],
        ["uri", "1http://x", "wrong_format"],
        ["uri", "a b:c", "wrong_format"],
        ["uri", "x:y\u{7}", "wrong_format"],
        ["uri", "x:\u{85}y", "wrong_format"],
        ["uri", "x:y\u{7F}z", "wrong_format"],
        ["date", "2026-02-28", "ok"],
        ["date", "2024-02-29", "ok"],
        ["date", "0000-02-29", "ok"],
        ["date", "0050-01-01", "ok"],
        ["date", "2026-02-30", "wrong_format"],
        ["date", "2023-02-29", "wrong_format"],
        ["date", "1900-02-29", "wrong_format"],
        ["date", "2026-04-31", "wrong_format"],
        ["date", "2026-13-01", "wrong_format"],
        ["date", "2026-00-10", "wrong_format"],
        ["date", "2026-1-01", "wrong_format"],
        ["date", "2026-01-01-01", "wrong_format"],
        ["date-time", "2026-12-24T10:00:00Z", "ok"],
        ["date-time", "2026-12-24T10:00Z", "ok"],
        ["date-time", "2026-12-24T10:00:00.5+01:00", "ok"],
        ["date-time", "2026-12-24T10:00:00-05:00", "ok"],
        ["date-time", "2026-12-24t10:00:60z", "ok"],
        ["date-time", "2026-12-24T10:00:00", "wrong_format"],
        ["date-time", "2026-12-24T10:00:61Z", "wrong_format"],
        ["date-time", "2026-12-24T24:00Z", "wrong_format"],
        ["date-time", "2026-12-24T10:00.5Z", "wrong_format"],
        ["date-time", "2026-12-24T10:00:00.Z", "wrong_format"],
        ["date-time", "2026-12-24T10:00+01", "wrong_format"],
        ["date-time", "2026-12-24T10:00+24:00", "wrong_format"],
        ["date-time", "2026-12-24 10:00Z", "wrong_format"],
        ["date-time", "2026-12-24T10Z", "wrong_format"],
    ] as const)("judges a %s answer %j as %s", (format, value, expected) => {
        expect(code(text({ format }), value)).toBe(expected);
    });

    it("counts the cap in .length units and the agent's own bounds in code points, and leaves an empty optional answer out", () => {
        // 2,000 emoji are 4,000 units: at the cap. One more is over it, though only 2,001 code points.
        expect(code(text(), "😀".repeat(QUESTION_TEXT_ANSWER_MAX / 2))).toBe("ok");
        expect(code(text(), "😀".repeat(QUESTION_TEXT_ANSWER_MAX / 2 + 1))).toBe("too_long");
        expect(code(text(), "x".repeat(QUESTION_TEXT_ANSWER_MAX))).toBe("ok");
        expect(code(text(), "x".repeat(QUESTION_TEXT_ANSWER_MAX + 1))).toBe("too_long");
        expect(code(text({ min: 2 }), "😀")).toBe("wrong_length");
        expect(code(text({ min: 2 }), "😀😀")).toBe("ok");
        expect(code(text({ max: 1 }), "😀")).toBe("ok");
        expect(code(text({ max: 1 }), "😀😀")).toBe("wrong_length");
        expect(validateAnswers([text()], [{ id: "f0", value: "" }])).toEqual({ answers: [], ok: true });
        expect(code(text({ required: true }), "")).toBe("required");
    });

    it("leaves an empty optional text unanswered whatever its shortest answer is, and still holds a typed one to it", () => {
        const fields: HostQuestionField[] = [{ id: "f0", kind: "text", label: "Note", min: 3, required: false }];

        expect(validateAnswers(fields, [{ id: "f0", value: "" }])).toEqual({ answers: [], ok: true });
        expect(validateAnswers(fields, [{ id: "f0", value: "ab" }])).toMatchObject({ ok: false, problem: { code: "wrong_length" } });
    });

    it("refuses a number that is not finite", () => {
        expect(code({ id: "f0", kind: "number", label: "N", required: false }, Infinity)).toBe("not_a_number");
    });
});
