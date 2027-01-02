import { describe, expect, it } from "vitest";

import { lineFeedsOf, parseJsonObject } from "./json-reply";

describe(parseJsonObject, () => {
    it("reads an object, and nothing that is valid json without being one", () => {
        expect(parseJsonObject('{"a":1}')).toStrictEqual({ a: 1 });
        expect(parseJsonObject("null")).toBeUndefined();
        expect(parseJsonObject("5")).toBeUndefined();
        expect(parseJsonObject("[1]")).toBeUndefined();
        expect(parseJsonObject('"x"')).toBeUndefined();
    });

    it("reads text that is not json as nothing", () => {
        expect(parseJsonObject('{"a":')).toBeUndefined();
        expect(parseJsonObject("")).toBeUndefined();
    });
});

describe(lineFeedsOf, () => {
    it("turns each carriage return, alone or before a line feed, into one line feed", () => {
        expect(lineFeedsOf("a\r\nb\rc\nd")).toBe("a\nb\nc\nd");
    });
});
