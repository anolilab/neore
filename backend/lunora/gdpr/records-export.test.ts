/**
 * The pure parts of the account export's records: a long text is cut to its bytes at a code point, a variable list to the row's share,
 * and the stored sections are held to what the file may give them, earlier sections first.
 */
import { describe, expect, it } from "vitest";

import {
    capRecordsToFile,
    fitText,
    fitVariables,
    jsonBytes,
    RECORD_ROW_BYTES,
    RECORD_SECTIONS,
    RECORDS_SECTION_BYTES,
    RECORDS_TOTAL_BYTES,
    recordRowFileBytes,
    recordsExportKey,
} from "./records-export";

const MiB = 1024 * 1024;

describe("fitText", () => {
    it("keeps a text that fits, and says nothing was cut", () => {
        expect(fitText("a short prompt", 1024)).toStrictEqual({ cut: false, text: "a short prompt" });
    });

    it("cuts a long text to its bytes as JSON", () => {
        const { cut, text } = fitText("x".repeat(10_000), 1000);

        expect(cut).toBe(true);
        expect(jsonBytes(text)).toBeLessThanOrEqual(1000);
        expect(text.length).toBeGreaterThan(800);
    });

    it("counts the escapes JSON writes: control characters take six bytes each", () => {
        const { cut, text } = fitText("\u{1}".repeat(5000), 1000);

        expect(cut).toBe(true);
        expect(jsonBytes(text)).toBeLessThanOrEqual(1000);
    });

    it("keeps the longest prefix that fits, not a shorter one", () => {
        for (const [text, max] of [
            ["x".repeat(10_000), 1000],
            ["\u{1}".repeat(5000), 1000],
            ["\u{1F680}".repeat(2000), 999],
            ["é".repeat(3000), 1001],
        ] as const) {
            const fitted = fitText(text, max);
            const next = [...text][[...fitted.text].length]!;

            expect(jsonBytes(fitted.text)).toBeLessThanOrEqual(max);
            expect(jsonBytes(fitted.text + next)).toBeGreaterThan(max);
        }
    });

    it("never splits a character of two UTF-16 units or leaves a replacement character", () => {
        const { text } = fitText("\u{1F680}".repeat(2000), 999);

        expect(jsonBytes(text)).toBeLessThanOrEqual(999);
        expect([...text].every((point) => point === "\u{1F680}")).toBe(true);
    });
});

describe("fitVariables", () => {
    const named = (count: number, value: string) =>
        Array.from({ length: count }, (_unused, index) => {
            return { name: `variable_${String(index)}`, value };
        });

    it("keeps a short list whole", () => {
        const variables = [
            { name: "client", value: "Ada" },
            { name: "tone", value: "friendly" },
        ];

        expect(fitVariables(variables)).toStrictEqual({ truncated: false, variables });
    });

    it("keeps every value of a list that fits the row, however many there are and however the values differ", () => {
        // A hundred values of 300 characters: about 32 KB, a quarter of what a row may take.
        const hundred = named(100, "v".repeat(300));

        expect(fitVariables(hundred)).toStrictEqual({ truncated: false, variables: hundred });

        // One value of 5,000 characters beside 29 short ones: about 6 KB.
        const mixed = [...named(29, "short"), { name: "long", value: "L".repeat(5000) }];

        expect(fitVariables(mixed)).toStrictEqual({ truncated: false, variables: mixed });

        // More than a hundred entries, as long as they fit.
        const many = named(250, "x");

        expect(fitVariables(many)).toStrictEqual({ truncated: false, variables: many });
    });

    it("cuts only the longest values of a list over the row's bytes, to one common length, so the short ones stay whole", () => {
        const variables = [
            ...named(3, "short"),
            ...Array.from({ length: 20 }, (_unused, index) => {
                return { name: `long_${String(index)}`, value: "L".repeat(100_000) };
            }),
        ];
        const fitted = fitVariables(variables);

        expect(fitted.truncated).toBe(true);
        expect(jsonBytes(fitted.variables)).toBeLessThanOrEqual(RECORD_ROW_BYTES);
        expect(fitted.variables.slice(0, 3)).toStrictEqual(variables.slice(0, 3));
        expect(fitted.variables).toHaveLength(23);

        const lengths = fitted.variables.slice(3).map((variable) => variable.value.length);

        // Every long value was cut, to the same length, and the row is nearly full: nothing was cut more than it had to be.
        expect(new Set(lengths).size).toBe(1);
        expect(lengths[0]).toBeGreaterThan(5000);
        expect(lengths[0]).toBeLessThan(100_000);
        expect(jsonBytes(fitted.variables)).toBeGreaterThan(RECORD_ROW_BYTES - 2048);
    });

    it("keeps a value that is longer than its share only up to the share, and one shorter than it whole", () => {
        const variables = [
            { name: "medium", value: "m".repeat(20_000) },
            { name: "huge", value: "h".repeat(500_000) },
        ];
        const fitted = fitVariables(variables);

        expect(fitted.truncated).toBe(true);
        expect(fitted.variables[0]).toStrictEqual(variables[0]);
        expect(fitted.variables[1]!.value.length).toBeLessThan(500_000);
        expect(jsonBytes(fitted.variables)).toBeLessThanOrEqual(RECORD_ROW_BYTES);
    });

    it("drops entries from the end only when the names alone pass the row, and says so", () => {
        const variables = Array.from({ length: 300 }, (_unused, index) => {
            return { name: `${String(index)}_${"n".repeat(480)}`, value: "v" };
        });
        const fitted = fitVariables(variables);

        expect(fitted.truncated).toBe(true);
        expect(fitted.variables.length).toBeGreaterThan(0);
        expect(fitted.variables.length).toBeLessThan(300);
        expect(fitted.variables[0]).toStrictEqual(variables[0]);
        expect(jsonBytes(fitted.variables)).toBeLessThanOrEqual(RECORD_ROW_BYTES);
    });
});

describe("recordsExportKey", () => {
    it("is one object a section under the run's prefix", () => {
        expect(recordsExportKey("gdpr-exports/browser-user-1/run-1/", "threadVariables")).toBe(
            "gdpr-exports/browser-user-1/run-1/records-threadVariables.json",
        );
    });
});

describe("capRecordsToFile", () => {
    /** A row that takes about `bytes` in the file. */
    const rowOf = (bytes: number) => {
        return { text: "t".repeat(bytes) };
    };

    it("keeps every row of a section that fits, and a section that was cut stays cut", () => {
        const capped = capRecordsToFile(
            { systemPromptPresets: { cut: false, rows: [rowOf(10), rowOf(10)] }, threadVariables: { cut: true, rows: [rowOf(10)] } },
            5 * MiB,
        );

        expect(capped.systemPromptPresets).toStrictEqual({ cut: false, rows: [rowOf(10), rowOf(10)] });
        expect(capped.threadVariables?.cut).toBe(true);
        expect(capped.threadVariables?.rows).toHaveLength(1);
    });

    it("cuts a section at its own bytes share", () => {
        const rows = Array.from({ length: 12 }, () => rowOf(300 * 1024));
        const capped = capRecordsToFile({ systemPromptPresets: { cut: false, rows } }, 100 * MiB)["systemPromptPresets"]!;

        expect(capped.cut).toBe(true);
        expect(capped.rows.length).toBeGreaterThan(0);
        expect(capped.rows.length).toBeLessThan(12);
        expect(capped.rows.reduce((sum: number, row) => sum + recordRowFileBytes(row), 0)).toBeLessThanOrEqual(RECORDS_SECTION_BYTES);
    });

    it("gives earlier sections their share first, and cuts the later ones to what is left", () => {
        const rows = (count: number) => Array.from({ length: count }, () => rowOf(300 * 1024));
        const capped = capRecordsToFile(
            {
                systemPromptPresets: { cut: false, rows: rows(6) },
                threadVariables: { cut: false, rows: rows(6) },
                userVariableDefaults: { cut: false, rows: rows(6) },
            },
            3 * MiB,
        );
        const total = RECORD_SECTIONS.reduce(
            (sum, section) => sum + (capped[section]?.rows ?? []).reduce((inner: number, row) => inner + recordRowFileBytes(row), 0),
            0,
        );

        expect(total).toBeLessThanOrEqual(3 * MiB);
        expect(capped.systemPromptPresets?.rows).toHaveLength(6);
        expect(capped.userVariableDefaults?.cut).toBe(true);
        expect(capped.userVariableDefaults?.rows.length).toBeLessThan(6);
    });

    it("never gives the records more than their total share, whatever the file leaves", () => {
        const rows = Array.from({ length: 8 }, () => rowOf(300 * 1024));
        const capped = capRecordsToFile(
            { systemPromptPresets: { cut: false, rows }, threadVariables: { cut: false, rows }, userVariableDefaults: { cut: false, rows } },
            1000 * MiB,
        );
        const total = RECORD_SECTIONS.reduce(
            (sum, section) => sum + (capped[section]?.rows ?? []).reduce((inner: number, row) => inner + recordRowFileBytes(row), 0),
            0,
        );

        expect(total).toBeLessThanOrEqual(RECORDS_TOTAL_BYTES);
    });

    it("leaves a section nothing was stored for out, and keeps none when the file has no room", () => {
        expect(capRecordsToFile({}, 5 * MiB)).toStrictEqual({});
        expect(capRecordsToFile({ systemPromptPresets: { cut: false, rows: [rowOf(1000)] } }, 0)).toStrictEqual({
            systemPromptPresets: { cut: true, rows: [] },
        });
    });
});
