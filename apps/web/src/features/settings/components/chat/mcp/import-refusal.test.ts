import { describe, expect, it } from "vitest";

import { refusalOf } from "./import-refusal";

describe("refusalOf", () => {
    it.each([
        ["Error invoking remote method 'device:mcp-import': Error: importing MCP servers is switched off on this computer", "switched_off"],
        ["an import is already open", "busy"],
        ["there is no file to read for these tools", "no_file"],
        ["too many files to name in one question; ask for fewer tools", "too_many_files"],
        ["the question waited too long; ask again", "expired"],
        ["something else went wrong", "failed"],
    ])("reads %j as %s", (message, expected) => {
        expect(refusalOf(new Error(message))).toBe(expected);
    });

    it("reads anything that is not an error as a failure", () => {
        expect(refusalOf("switched off")).toBe("failed");
        expect(refusalOf(undefined)).toBe("failed");
    });
});
