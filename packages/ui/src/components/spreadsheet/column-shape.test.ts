import { describe, expect, it } from "vitest";

import { columnShape, numberOf } from "./column-shape";

describe(numberOf, () => {
    it.each<[string, number | undefined]>([
        ["42", 42],
        ["-3.5", -3.5],
        ["+5", 5],
        [".5", 0.5],
        ["0.500", 0.5],
        ["1.5e3", 1500],
        ["1e-5", 0.00001],
        ["1,234", 1234],
        ["1,234,567.89", 1_234_567.89],
        ["1 234.5", 1234.5],
        ["$1,200", 1200],
        ["99 €", 99],
        ["12%", 12],
        ["007", undefined],
        ["e5", undefined],
        ["E12", undefined],
        ["1E5", undefined],
        ["+49 123", undefined],
        ["+4915112345678", undefined],
        ["0,500", undefined],
        ["12345678901234567890", undefined],
        ["2026-01-02", undefined],
        ["1.2.3", undefined],
        ["12a", undefined],
        ["-", undefined],
        ["", undefined],
    ])("reads %j as %j", (text, expected) => {
        expect(numberOf(text)).toBe(expected);
    });

    it.each<[string, number | undefined]>([
        ["0,500", 0.5],
        ["1.234.567,89", 1_234_567.89],
        ["1 234,5", 1234.5],
        ["1.5", undefined],
    ])("reads %j with a decimal comma as %j", (text, expected) => {
        expect(numberOf(text, ",")).toBe(expected);
    });
});

describe(columnShape, () => {
    it.each<[string, unknown[], boolean]>([
        ["numbers and empty cells", ["4", "", "12"], true],
        ["cells that are numbers already", [4, null, 12.5], true],
        ["one word among numbers, however late it comes", [...Array.from({ length: 5000 }, String), "n/a"], false],
        ["nothing", ["", null], false],
        ["yes and no", [true, false], false],
        ["decimal commas", ["0,500", "12,25"], true],
        ["thousands that read the same way with either sign", ["1,200", "15,000"], true],
        ["a comma that may be either", ["1,200", "950"], false],
        ["prices", ["1.10", "1.90"], true],
        ["versions", ["1.9", "1.10"], false],
        ["part numbers", ["E12", "7"], false],
        ["phone numbers", ["+49 123", "+49 456"], false],
    ])("reads a column of %s", (_name, cells, numeric) => {
        expect(columnShape("c", cells).numeric).toBe(numeric);
    });

    it("looks no further than the first cell that is no number, nor for a width past the widest one", () => {
        const cells = Object.defineProperty(["n/a"], 1, {
            enumerable: true,
            get: () => {
                throw new Error("read on");
            },
        });

        expect(columnShape("x".repeat(40), cells)).toStrictEqual({ numeric: false, widthCh: 40 });
    });

    it("does not say what a column is while its sheet is being written", () => {
        expect(columnShape("seats", ["4", "12"], false)).toStrictEqual({ numeric: false, widthCh: 6 });
    });

    it("is as wide as its widest cell, within bounds", () => {
        expect(columnShape("id", ["1"]).widthCh).toBe(6);
        expect(columnShape("name", ["margaret hamilton"]).widthCh).toBe(17);
        expect(columnShape("name", ["東京都千代田区"]).widthCh).toBe(14);
        expect(columnShape("note", ["x".repeat(500)]).widthCh).toBe(40);
    });
});
