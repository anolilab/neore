import { describe, expect, it } from "vitest";

import type { ComputerCopy } from "./computer-skills";
import { copyOf, stateOf } from "./computer-skills";

const skill = { folder: "claude" as const, name: "review", path: "~/.claude/skills/review/SKILL.md", sha256: "a", status: "found" as const };
const copy: ComputerCopy = { changedHere: false, deviceId: "d1", folder: "claude", name: "review", sha256: "a", skillId: "s1", slug: "review" };

describe(copyOf, () => {
    it("finds the skill taken from this place, else one with the same text", () => {
        const other = { ...copy, folder: "agents", skillId: "s2" };

        expect(copyOf(skill, "d1", [other, copy])).toBe(copy);
        expect(copyOf(skill, "d1", [other])).toBe(other);
        // The same place on another computer says nothing by itself.
        expect(copyOf({ ...skill, sha256: "b" }, "d2", [copy])).toBeUndefined();
    });
});

describe(stateOf, () => {
    it.each([
        ["new", skill, undefined],
        ["same", skill, copy],
        ["changedThere", { ...skill, sha256: "b" }, copy],
        ["changedHere", skill, { ...copy, changedHere: true }],
        ["changedBoth", { ...skill, sha256: "b" }, { ...copy, changedHere: true }],
        ["unreadable", { ...skill, status: "refused" as const }, copy],
        ["unreadable", { ...skill, sha256: undefined }, copy],
    ])("is %s", (state, listed, known) => {
        expect(stateOf(listed, known)).toBe(state);
    });
});
