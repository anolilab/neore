import { describe, expect, it } from "vitest";

import { delimiterForFilename, exceedsRowLimit, joinSpacedQuotes, parseDelimited } from "./delimited-columns";

const LIMITS = { maxChars: 10_000_000, maxColumns: 50, maxRows: 100 };

const wideRow = (columns: number, delimiter = ","): string => Array.from({ length: columns }, (_, index) => `c${index}`).join(delimiter);

describe(parseDelimited, () => {
    it("reads the header and every row, the ones longer than the header too", () => {
        expect(parseDelimited('\n\na,b\n"x,y",2\n\n1,2,3\n', LIMITS)).toStrictEqual({
            cutColumns: 0,
            cutRows: false,
            headers: ["a", "b"],
            rows: [
                ["x,y", "2"],
                ["1", "2", "3"],
            ],
        });
    });

    it("keeps the first columns, and counts the rest by the widest row", () => {
        const sheet = parseDelimited(`a,b\n${wideRow(200_000)}\n1,2\n`, LIMITS);

        expect(sheet.cutColumns).toBe(199_950);
        expect(sheet.rows[0]).toHaveLength(50);
        expect(sheet.rows[1]).toStrictEqual(["1", "2"]);
    });

    it("says there are more rows only when there are", () => {
        const rows = (count: number) => `h\n${"x\n\n".repeat(count)}`;

        expect(parseDelimited(rows(100), LIMITS)).toMatchObject({ cutRows: false, rows: { length: 100 } });
        expect(parseDelimited(rows(101), LIMITS)).toMatchObject({ cutRows: true, rows: { length: 100 } });
    });

    it("reads no further than its share of characters, and leaves out the row it was cut in", () => {
        expect(parseDelimited("h\none\ntwo\nthree", { ...LIMITS, maxChars: 11 })).toMatchObject({ cutRows: true, rows: [["one"], ["two"]] });
    });

    it("keeps the fields of a tab-separated text that has commas in them, when told the delimiter", () => {
        expect(parseDelimited("name\tcity\nDoe, Jane\tOslo, Norway\n", LIMITS, "\t").rows).toStrictEqual([["Doe, Jane", "Oslo, Norway"]]);
        expect(delimiterForFilename("data.TSV")).toBe("\t");
        expect(delimiterForFilename("data.csv")).toBeUndefined();
        expect(delimiterForFilename()).toBeUndefined();
    });

    it("reads a quoted field behind a space as one field", () => {
        expect(parseDelimited('name, city, state\nAnna, "Berlin, Mitte", ok\n', LIMITS, ",").rows).toStrictEqual([["Anna", "Berlin, Mitte", " ok"]]);
        expect(parseDelimited('name; city\nAnna;  "Berlin; Mitte"\n', LIMITS).rows).toStrictEqual([["Anna", "Berlin; Mitte"]]);
    });

    it("handles empty content", () => {
        expect(parseDelimited("", LIMITS)).toStrictEqual({ cutColumns: 0, cutRows: false, headers: [], rows: [] });
    });
});

describe(joinSpacedQuotes, () => {
    it.each([
        ["a field in quotes behind spaces", 'a,  "b, c" ,d', 'a,"b, c" ,d'],
        ["the first field of a line", 'a\n "b, c",d', 'a\n"b, c",d'],
        ["a line break and quotes in it", 'a, "b\n""c"" , d"\ne', 'a,"b\n""c"" , d"\ne'],
        ["a tab, unless it is the delimiter", 'a,\t"b, c"', 'a,"b, c"'],
    ])("joins %s", (_name, content, expected) => {
        expect(joinSpacedQuotes(content, ",")).toBe(expected);
    });

    it.each([
        ["a quoted field that has a comma and a quote behind a space", 'a,"b, ""c"" , d",e'],
        ["a quote in a text", 'a, 5" wide,b, "tall" one,c'],
        ["a quote that is never closed", 'a, "tall\nAnna,Berlin'],
        ["one that only the next row's quote would close", 'a, "tall\nAnna,"Berlin, Mitte"'],
        ["the fields of a tab-separated text", 'a\t "b" c'],
    ])("leaves %s alone", (_name, content) => {
        expect(joinSpacedQuotes(content, ",")).toBe(content);
    });
});

describe(exceedsRowLimit, () => {
    it("is false for a file within the row limit, true one row past it", () => {
        expect(exceedsRowLimit("a\nb\nc", 3)).toBe(false);
        expect(exceedsRowLimit("a\nb\nc\nd", 3)).toBe(true);
    });

    it("refuses a file of very many short rows without splitting it", () => {
        expect(exceedsRowLimit("a\n".repeat(100_000), 20_000)).toBe(true);
    });
});

describe("records a row limit counts", () => {
    it("does not count a line break inside a quoted field, so a multiline cell is one row", () => {
        expect(exceedsRowLimit('h\n"a\nb\nc"\n', 2)).toBe(false);
        expect(exceedsRowLimit('h\n"a\nb\nc"\n"d\ne"\n', 2)).toBe(true);
    });

    it("reads an escaped quote inside a quoted field as text, not as the end of it", () => {
        expect(exceedsRowLimit('"say ""hi""\nthere"\nx\n', 2)).toBe(false);
        expect(exceedsRowLimit('"say ""hi""\nthere"\nx\ny\n', 2)).toBe(true);
    });

    it("treats a quote inside an unquoted field as text", () => {
        expect(exceedsRowLimit('a"b\nc\n', 2)).toBe(false);
        expect(exceedsRowLimit('a"b\nc\nd\n', 2)).toBe(true);
    });

    it("opens a quoted field only after the delimiter, so a tab before a quote does not hide a break", () => {
        expect(exceedsRowLimit('a,b\t"c\nd"\n', 1, ",")).toBe(true);
    });

    it("skips a line that is only an empty quoted field, as Papa does", () => {
        expect(exceedsRowLimit('""\nb\nc\n', 2)).toBe(false);
    });

    it("skips blank lines, as the renderer does", () => {
        expect(exceedsRowLimit("a\n\n\nb\n\n", 2)).toBe(false);
        expect(exceedsRowLimit("a\n\n\nb\n\nc\n", 2)).toBe(true);
    });

    it("admits exactly 20,000 newline-terminated records and refuses one more", () => {
        expect(exceedsRowLimit("a,b\n".repeat(20_000), 20_000)).toBe(false);
        expect(exceedsRowLimit("a,b\n".repeat(20_001), 20_000)).toBe(true);
    });
});

describe("line breaks a row limit counts", () => {
    it("counts a lone CR as a line break, so a CR-only table of too many rows is refused", () => {
        expect(exceedsRowLimit("a\r".repeat(20_001), 20_000)).toBe(true);
    });

    it("counts a CRLF pair once, the same as LF", () => {
        expect(exceedsRowLimit("a\r\nb\r\n", 2)).toBe(exceedsRowLimit("a\nb\n", 2));
        expect(exceedsRowLimit("a\r\nb\r\n", 1)).toBe(true);
        expect(exceedsRowLimit("a\r\nb\r\n", 2)).toBe(false);
    });

    it("does not count the break that ends the file as another record", () => {
        expect(exceedsRowLimit("a\n".repeat(20_000), 20_000)).toBe(false);
        expect(exceedsRowLimit("a\n".repeat(20_001), 20_000)).toBe(true);
        expect(exceedsRowLimit("a\nb", 1)).toBe(true);
    });
});
