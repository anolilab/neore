import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { HostQuestionField } from "../../acp/question";
import { fitsFormat } from "../../acp/question";
import { boundsHint, coreFailure, initialDrafts, questionsSignature, readField, readForm, waitText } from "./question-form";

const field = (overrides: Partial<HostQuestionField> & Pick<HostQuestionField, "kind">): HostQuestionField => {
    return { id: "f0", label: "Label", required: false, ...overrides };
};

describe("the light format checks", () => {
    // The same rows the core is held to (`packages/device-core/src/acp_question.rs`).
    const rows = JSON.parse(readFileSync(new URL("../../../../../packages/device-core/tests/common/question_formats.json", import.meta.url), "utf8")) as {
        format: "date" | "date-time" | "email" | "uri";
        ok: boolean;
        value: string;
    }[];

    it.each(rows)("$format $value is $ok", (row) => {
        expect(fitsFormat(row.format, row.value)).toBe(row.ok);
    });
});

describe("the first draft of a field", () => {
    it("is the agent's default, in the form each control holds it, and empty otherwise", () => {
        const drafts = initialDrafts([
            field({ default: "hi", id: "f0", kind: "text" }),
            field({ default: 4, id: "f1", kind: "integer" }),
            field({ default: false, id: "f2", kind: "boolean" }),
            field({ choices: ["a", "b"], default: [1], id: "f3", kind: "choice" }),
            field({ choices: ["a", "b"], default: [0, 1], id: "f4", kind: "multi_choice" }),
            field({ id: "f5", kind: "text" }),
            field({ id: "f6", kind: "boolean" }),
            field({ choices: ["a"], id: "f7", kind: "choice" }),
        ]);

        expect([...drafts]).toEqual([
            ["f0", "hi"],
            ["f1", "4"],
            ["f2", "no"],
            ["f3", [1]],
            ["f4", [0, 1]],
            ["f5", ""],
            ["f6", ""],
            ["f7", []],
        ]);
    });
});

describe("reading an answer", () => {
    it("marks a required field that is empty, and leaves out an optional one", () => {
        expect(readField(field({ kind: "text", required: true }), "")).toEqual({ error: "Required." });
        expect(readField(field({ kind: "text" }), "")).toEqual({});
        expect(readField(field({ kind: "number", required: true }), "  ")).toEqual({ error: "Required." });
        expect(readField(field({ kind: "boolean", required: true }), "")).toEqual({ error: "Choose Yes or No." });
        expect(readField(field({ choices: ["a"], kind: "choice", required: true }), [])).toEqual({ error: "Pick one." });
        expect(readField(field({ choices: ["a"], kind: "multi_choice", required: true }), [])).toEqual({ error: "Pick at least 1 choice." });
        expect(readField(field({ choices: ["a"], kind: "multi_choice" }), [])).toEqual({});
    });

    it("counts a text's length in characters against its bounds", () => {
        const bounded = field({ kind: "text", max: 3, min: 2 });

        expect(readField(bounded, "ab")).toEqual({ answer: "ab" });
        expect(readField(bounded, "😀😀")).toEqual({ answer: "😀😀" });
        expect(readField(bounded, "a")).toEqual({ error: "At least 2 characters." });
        expect(readField(bounded, "abcd")).toEqual({ error: "At most 3 characters." });
        expect(readField(field({ kind: "text", min: 1 }), "a")).toEqual({ answer: "a" });
        expect(readField(field({ kind: "text", min: 2 }), "a")).toEqual({ error: "At least 2 characters." });
        expect(readField(field({ kind: "text", max: 1 }), "ab")).toEqual({ error: "At most 1 character." });
    });

    it("checks a format of a text", () => {
        expect(readField(field({ format: "email", kind: "text" }), "a@b")).toEqual({ error: "Enter an email address." });
        expect(readField(field({ format: "email", kind: "text" }), "a@b.co")).toEqual({ answer: "a@b.co" });
        expect(readField(field({ format: "date", kind: "text" }), "2023-02-29")).toEqual({ error: "Enter a date as YYYY-MM-DD." });
        expect(readField(field({ format: "uri", kind: "text" }), "x y")).toEqual({ error: "Enter an address like https://example.com." });
        expect(readField(field({ format: "date-time", kind: "text" }), "2024-05-06")).toEqual({ error: "Enter a date and time like 2024-05-06T07:08:09Z." });
    });

    it("reads numbers: finite, whole for an integer, within the bounds, and never from a word", () => {
        const number = field({ kind: "number", max: 10.5, min: -1 });
        const integer = field({ kind: "integer", max: 100 });

        expect(readField(number, " 2.5 ")).toEqual({ answer: 2.5 });
        expect(readField(number, "-1")).toEqual({ answer: -1 });
        expect(readField(number, "1e1")).toEqual({ answer: 10 });
        expect(readField(number, ".5")).toEqual({ answer: 0.5 });
        expect(readField(number, "11")).toEqual({ error: "At most 10.5." });
        expect(readField(number, "-2")).toEqual({ error: "At least -1." });

        for (const odd of ["abc", "1,5", "Infinity", "NaN", "0x10", "1 2", "--1", "1e999"]) {
            expect(readField(number, odd), odd).toEqual({ error: "Enter a number." });
        }

        expect(readField(integer, "7")).toEqual({ answer: 7 });
        expect(readField(integer, "7.5")).toEqual({ error: "Enter a whole number." });
        expect(readField(integer, "7.0")).toEqual({ answer: 7 });
        expect(readField(integer, "101")).toEqual({ error: "At most 100." });
        expect(readField(integer, "1e300")).toEqual({ error: "Enter a whole number." });
    });

    it("reads a boolean and the choices", () => {
        expect(readField(field({ kind: "boolean" }), "yes")).toEqual({ answer: true });
        expect(readField(field({ kind: "boolean" }), "no")).toEqual({ answer: false });
        expect(readField(field({ choices: ["a", "b"], kind: "choice" }), [1])).toEqual({ answer: [1] });
        expect(readField(field({ choices: ["a", "b"], kind: "choice" }), [0, 1])).toEqual({});
        expect(readField(field({ choices: ["a", "b"], kind: "choice", required: true }), [0, 1])).toEqual({ error: "Pick one." });

        const many = field({ choices: ["a", "b", "c"], kind: "multi_choice", max: 2, min: 1 });

        expect(readField(many, [2, 0, 2])).toEqual({ answer: [2, 0] });
        expect(readField(many, [0, 1, 2])).toEqual({ error: "Pick at most 2 choices." });
        expect(readField({ ...many, min: 2, required: false }, [0])).toEqual({ error: "Pick at least 2 choices." });
    });

    it("reads the whole form: the answers in the form's order, or the message of each field that does not fit", () => {
        const fields = [field({ id: "f0", kind: "text", required: true }), field({ id: "f1", kind: "integer", max: 3 }), field({ id: "f2", kind: "boolean" })];
        const ok = readForm(
            fields,
            new Map([
                ["f0", "Ada"],
                ["f1", "2"],
                ["f2", ""],
            ]),
        );

        expect(ok.answers).toEqual([
            { id: "f0", value: "Ada" },
            { id: "f1", value: 2 },
        ]);
        expect([...ok.errors]).toEqual([]);

        const bad = readForm(
            fields,
            new Map([
                ["f0", ""],
                ["f1", "9"],
            ]),
        );

        expect(bad.answers).toEqual([]);
        expect([...bad.errors]).toEqual([
            ["f0", "Required."],
            ["f1", "At most 3."],
        ]);
    });
});

describe("an answer the core refused", () => {
    const fields = [
        field({ id: "f0", kind: "text", max: 5, min: 2 }),
        field({ id: "f1", kind: "integer", max: 9, min: 1 }),
        field({ choices: ["a", "b"], id: "f2", kind: "multi_choice", max: 2, min: 1 }),
        field({ format: "email", id: "f3", kind: "text" }),
    ];

    it("is worded for its field in plain words, never as the core's token", () => {
        expect(coreFailure("f0: wrong length", fields)).toEqual({ id: "f0", message: "Use 2 to 5 characters." });
        expect(coreFailure("f1: out of range", fields)).toEqual({ id: "f1", message: "Enter a number from 1 to 9." });
        expect(coreFailure("f2: wrong number of picks", fields)).toEqual({ id: "f2", message: "Pick 1 to 2." });
        expect(coreFailure("f3: wrong format", fields)).toEqual({ id: "f3", message: "Enter an email address." });
        expect(coreFailure("f0: required", fields)).toEqual({ id: "f0", message: "Required." });
        expect(coreFailure("f0: too long", fields)?.message).toBe("At most 4000 characters.");
    });

    it("is left alone when it names no field of the question or a reason this window does not know", () => {
        expect(coreFailure("f9: wrong length", fields)).toBeUndefined();
        expect(coreFailure("f0: something new", fields)).toBeUndefined();
        expect(coreFailure("already_answered", fields)).toBeUndefined();
        expect(coreFailure("an answer to a field the question does not have", fields)).toBeUndefined();
    });

    it("counts a text answer against the cap in UTF-16 units, as the backend does", () => {
        const free = field({ kind: "text" });

        expect(readField(free, "a".repeat(4000))).toEqual({ answer: "a".repeat(4000) });
        expect(readField(free, "😀".repeat(2000))).toEqual({ answer: "😀".repeat(2000) });
        expect(readField(free, `${"a".repeat(3999)}😀`)).toEqual({ error: "At most 4000 characters." });
    });
});

describe("the time left to answer", () => {
    it("counts down, warns in the last five minutes and speaks only when a step is crossed", () => {
        expect(waitText(30 * 60_000)).toEqual({ isSoon: false, shown: "Expires in 30:00", spoken: "More than 5 minutes left to answer." });
        expect(waitText(5 * 60_000)).toEqual({ isSoon: true, shown: "Answer soon: expires in 5:00", spoken: "Less than 5 minutes left to answer." });
        expect(waitText(61_000).spoken).toBe("Less than 5 minutes left to answer.");
        expect(waitText(9000)).toEqual({ isSoon: true, shown: "Answer soon: expires in 0:09", spoken: "Less than a minute left to answer." });
        expect(waitText(0).shown).toBe("The time to answer is up.");
    });
});

describe("the hints and the redraw", () => {
    it("words a field's bounds", () => {
        expect(boundsHint(field({ kind: "text", max: 20, min: 2 }))).toBe("2 to 20 characters");
        expect(boundsHint(field({ kind: "text", max: 1 }))).toBe("Up to 1 character");
        expect(boundsHint(field({ kind: "integer", min: 1 }))).toBe("At least 1");
        expect(boundsHint(field({ kind: "number", max: 5, min: 0 }))).toBe("0 to 5");
        expect(boundsHint(field({ choices: ["a"], kind: "multi_choice", max: 3, min: 1 }))).toBe("Pick 1 to 3");
        expect(boundsHint(field({ kind: "boolean" }))).toBeUndefined();
    });

    it("redraws when the set of waiting questions changes, and not otherwise", () => {
        expect(questionsSignature([{ id: 1 }, { id: 2 }])).toBe("1,2");
        expect(questionsSignature([{ id: 1 }, { id: 2 }])).toBe(questionsSignature([{ id: 1 }, { id: 2 }]));
        expect(questionsSignature([{ id: 2 }])).not.toBe(questionsSignature([{ id: 1 }, { id: 2 }]));
        expect(questionsSignature([])).toBe("");
    });
});
