import { describe, expect, it } from "vitest";

import type { HostQuestionField } from "./question-answers";

import { answersOfDraft, draftProblems, fromLocalDateTime, initialDraft, parseTypedNumber, toLocalDateTime } from "./question-draft";

const FIELDS: HostQuestionField[] = [
    { default: "main", id: "f0", kind: "text", label: "Branch", required: true },
    { choices: ["Fast", "Safe"], default: [1], id: "f1", kind: "choice", label: "Mode", required: true },
    { id: "f2", kind: "boolean", label: "Tests", required: false },
    { id: "f3", kind: "integer", label: "Retries", max: 5, min: 1, required: false },
    { choices: ["a", "b", "c"], id: "f4", kind: "multi_choice", label: "Targets", max: 2, required: false },
];

const ZONE = /Z$/u;
const SECONDS = /:\d\d:\d\d/u;
const TWELVE_AND_A_HALF = /^12[,.]5$/u;

describe("a form question's draft", () => {
    it("starts from the defaults and sends them as the answers", () => {
        expect(answersOfDraft(FIELDS, initialDraft(FIELDS))).toEqual([
            { id: "f0", value: "main" },
            { id: "f1", value: [1] },
        ]);
    });

    it("names each field that is wrong, with the backend's own codes", () => {
        const draft = {
            ...initialDraft(FIELDS),
            f0: { picks: [], text: "" },
            f3: { picks: [], text: "2.5" },
            f4: { picks: [0, 1, 2], text: "" },
        };

        expect(draftProblems(FIELDS, draft)).toEqual({ f0: "required", f3: "not_a_whole_number", f4: "wrong_picks" });
        expect(draftProblems(FIELDS, { ...draft, f3: { picks: [], text: "abc" } }).f3).toBe("not_a_number");
    });

    it("leaves an unanswered optional field out and keeps a yes or no as a value", () => {
        const draft = { ...initialDraft(FIELDS), f2: { bool: false, picks: [], text: "" } };

        expect(answersOfDraft(FIELDS, draft).map((answer) => answer.id)).toEqual(["f0", "f1", "f2"]);
        expect(answersOfDraft(FIELDS, draft)[2]?.value).toBe(false);
    });

    it("sends a date and time with its zone, and shows a stored one in local time", () => {
        const field: HostQuestionField = { format: "date-time", id: "f0", kind: "text", label: "When", required: true };
        const local = toLocalDateTime("2026-12-24T10:30:00Z");
        const [answer] = answersOfDraft([field], { f0: { picks: [], text: local } });

        expect(new Date(String(answer?.value)).getTime()).toBe(new Date("2026-12-24T10:30:00Z").getTime());
        expect(String(answer?.value)).toMatch(ZONE);
        expect(fromLocalDateTime("nope")).toBe("");
        expect(draftProblems([field], { f0: { picks: [], text: "nope" } })).toEqual({ f0: "wrong_format" });
    });

    it("takes a typed date and time with a space, and refuses one that does not exist", () => {
        expect(fromLocalDateTime("2026-03-31 14:30")).toBe(fromLocalDateTime("2026-03-31T14:30"));
        expect(fromLocalDateTime("2026-03-31 14:30")).toMatch(ZONE);
        expect(fromLocalDateTime("2026-02-30 10:00")).toBe("");
        expect(fromLocalDateTime("2026-03-31 25:00")).toBe("");
        expect(fromLocalDateTime("31.03.2026 14:30")).toBe("");
    });

    it("reads a number with the locale's own decimal separator, and plain decimal text only", () => {
        expect(parseTypedNumber("1,5", "de")).toBe(1.5);
        expect(parseTypedNumber(",5", "de")).toBe(0.5);
        expect(parseTypedNumber("-2,25", "de")).toBe(-2.25);
        expect(parseTypedNumber("1.5", "en")).toBe(1.5);
        expect(parseTypedNumber("+3", "en")).toBe(3);

        // The other locale's separator, grouping, exponents, hex and words are not numbers.
        for (const [text, locale] of [
            ["1.5", "de"],
            ["1,5", "en"],
            ["1,000.5", "en"],
            ["0x10", "en"],
            ["1e999", "en"],
            ["1e3", "de"],
            ["Infinity", "en"],
            ["-", "en"],
            ["1,5,5", "de"],
            ["", "en"],
        ] as const) {
            expect(Number.isNaN(parseTypedNumber(text, locale))).toBe(true);
        }
    });

    it("gives the whole-number error for a decimal in an integer field, in German and in English", () => {
        const field: HostQuestionField = { id: "f0", kind: "integer", label: "N", required: false };
        const codeOf = (text: string, locale: string) => draftProblems([field], { f0: { picks: [], text } }, locale).f0;

        expect(codeOf("2,5", "de")).toBe("not_a_whole_number");
        expect(codeOf("2,0", "de")).toBeUndefined();
        expect(codeOf("2.5", "en")).toBe("not_a_whole_number");
        expect(codeOf("2.5", "de")).toBe("not_a_number");
        expect(codeOf("0x10", "en")).toBe("not_a_number");
        expect(codeOf("1e999", "en")).toBe("not_a_number");
    });

    it("shows a number default with the locale's separator and sends it as the same number", () => {
        const field: HostQuestionField = { default: 1.5, id: "f0", kind: "number", label: "N", required: false };

        expect(initialDraft([field], "de").f0?.text).toBe("1,5");
        expect(initialDraft([field], "en").f0?.text).toBe("1.5");
        expect(answersOfDraft([field], initialDraft([field], "de"), "de")).toEqual([{ id: "f0", value: 1.5 }]);
    });

    it.each([1e-21, 0.1, -2.5, 123_456_789.123, Number.MIN_VALUE, Number.MAX_SAFE_INTEGER, 1e21])(
        "sends the number default %s as it came when it is left alone",
        (value) => {
            const field: HostQuestionField = { default: value, id: "f0", kind: "number", label: "N", required: true };

            for (const locale of ["en", "de"]) {
                expect(answersOfDraft([field], initialDraft([field], locale), locale)).toEqual([{ id: "f0", value }]);
            }
        },
    );

    it("sends a date-time default that is left alone word for word, so an hour that comes twice keeps its moment", () => {
        const field: HostQuestionField = { default: "2026-11-01T06:30:00Z", format: "date-time", id: "f0", kind: "text", label: "When", required: true };
        const draft = initialDraft([field]);

        expect(answersOfDraft([field], draft)).toEqual([{ id: "f0", value: "2026-11-01T06:30:00Z" }]);

        const edited = answersOfDraft([field], { f0: { picks: [], text: "2026-12-24T10:30" } });

        expect(edited).toEqual([{ id: "f0", value: new Date("2026-12-24T10:30").toISOString() }]);
    });

    it.each(["ar-EG", "fa", "mr", "de", "en"])("writes a number default in ASCII digits and sends it back as the same number in %s", (locale) => {
        const field: HostQuestionField = { default: 12.5, id: "f0", kind: "number", label: "N", required: false };
        const draft = initialDraft([field], locale);

        expect(draft.f0?.text).toMatch(TWELVE_AND_A_HALF);
        expect(draftProblems([field], draft, locale)).toEqual({});
        expect(answersOfDraft([field], draft, locale)).toEqual([{ id: "f0", value: 12.5 }]);
    });

    it("reads digits typed in another script", () => {
        expect(parseTypedNumber("١٢.٥", "ar-EG")).toBe(12.5);
        expect(parseTypedNumber("۱۲.۵", "fa")).toBe(12.5);
        expect(parseTypedNumber("१२.५", "mr")).toBe(12.5);
        expect(parseTypedNumber("-٣", "en")).toBe(-3);
    });

    it("keeps the seconds of a date-time default that is left alone", () => {
        const field: HostQuestionField = { default: "2026-12-24T10:30:45Z", format: "date-time", id: "f0", kind: "text", label: "When", required: true };
        const [answer] = answersOfDraft([field], initialDraft([field]));

        expect(toLocalDateTime("2026-12-24T10:30:45Z")).toContain(":45");
        expect(toLocalDateTime("2026-12-24T10:30:00Z")).not.toMatch(SECONDS);
        expect(new Date(String(answer?.value)).getTime()).toBe(new Date("2026-12-24T10:30:45Z").getTime());
    });
});
