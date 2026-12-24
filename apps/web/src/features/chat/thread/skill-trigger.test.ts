import { describe, expect, it } from "vitest";

import { matchesSkillPrefix, skillTriggerAtCursor } from "./skill-trigger";

const atEnd = (text: string) => skillTriggerAtCursor(text, text.length);

describe("skillTriggerAtCursor", () => {
    it("reads a $ at the start of the draft, and a $ with a letter after it anywhere", () => {
        expect(atEnd("$")).toEqual({ query: "", start: 0 });
        expect(atEnd("$rev")).toEqual({ query: "rev", start: 0 });
        expect(atEnd("look at this $code-rev")).toEqual({ query: "code-rev", start: 13 });
        expect(atEnd("look in /src/app for $dep")).toEqual({ query: "dep", start: 21 });
        expect(atEnd("first line\n$rev")).toEqual({ query: "rev", start: 11 });
    });

    it.each(["it costs 5 $", "$20", "$(date)", "US$rev", "$rev iew", "$HOME/bin", "why is $PR", "$PATH", "/review check $dep"])("leaves %s as text", (text) => {
        expect(atEnd(text)).toBeNull();
    });
});

describe("matchesSkillPrefix", () => {
    const skill = { name: "Code Review", slug: "review-pr" };

    it("matches the start of the slug or of a word in either, and nothing inside a word", () => {
        expect(["", "rev", "REVIEW-", "pr", "code"].every((query) => matchesSkillPrefix(skill, query))).toBe(true);
        expect(matchesSkillPrefix(skill, "view")).toBe(false);
    });
});
