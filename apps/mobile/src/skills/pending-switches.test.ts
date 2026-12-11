import { describe, expect, it } from "vitest";

import { applyPending, dropPending } from "./pending-switches";
import type { SkillRow } from "./skills-api";

const row = (id: string, isEnabled: boolean): SkillRow => {
    return { description: `About ${id}`, id, isEnabled, name: `Skill ${id}`, slug: id };
};

describe("applyPending", () => {
    const rows = [row("a", false), row("b", true)];

    it("holds a flipped switch in its new position", () => {
        expect(applyPending(rows, { a: true })).toEqual([row("a", true), row("b", true)]);
    });
});

describe("dropPending", () => {
    it("releases one skill's switch and leaves the others", () => {
        expect(dropPending({ a: true, b: false }, "a")).toEqual({ b: false });
    });
});
