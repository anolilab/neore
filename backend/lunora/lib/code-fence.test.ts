import { describe, expect, it } from "vitest";

import { withoutFencedCode } from "./code-fence";

describe("withoutFencedCode", () => {
    it.each([
        ["text around a block", "before\n```json\ncode\n```\nafter", "before\nafter"],
        ["a shorter fence inside a longer one", "before\n````\n```\ncode\n```\nstill code\n````\nafter", "before\nafter"],
        ["a fence of the other kind inside", "~~~\n```\n```\ncode\n~~~\nafter", "after"],
        ["a fence with words behind it, which closes nothing", "```\ncode\n``` js\ncode\n```\nafter", "after"],
        ["a block that is never closed", "before\n```\ncode\n\ncode", "before"],
        ["code in a line, which is no block", "```a`b``` stays\nafter", "```a`b``` stays\nafter"],
        ["no block", "one\n\ntwo", "one\n\ntwo"],
    ])("reads %s", (_name, text, rest) => {
        expect(withoutFencedCode(text)).toBe(rest);
    });
});
