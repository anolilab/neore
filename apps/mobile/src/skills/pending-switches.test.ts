import { describe, expect, it } from "vitest";

import { applyPending, dropPending, settlePending } from "./pending-switches";
import type { SkillRow } from "./skills-api";

const row = (id: string, isEnabled: boolean): SkillRow => {
    return { description: `About ${id}`, id, isEnabled, name: `Skill ${id}`, slug: id };
};

describe("applyPending and settlePending", () => {
    const rows = [row("a", false), row("b", true)];

    it("holds a flipped switch in its new position", () => {
        expect(applyPending(rows, { a: true })).toEqual([row("a", true), row("b", true)]);
    });

    it("keeps a pending switch until the server's list agrees, then drops it", () => {
        expect(settlePending(rows, { a: true })).toEqual({ a: true });
        expect(settlePending([row("a", true), row("b", true)], { a: true })).toEqual({});
    });

    it("drops the pending switch of a skill that is gone, and returns the same object when nothing changes", () => {
        const pending = { a: true };

        expect(settlePending([row("b", true)], pending)).toEqual({});
        expect(settlePending(rows, pending)).toBe(pending);
    });
});

describe("dropPending", () => {
    it("releases one skill's switch and leaves the others", () => {
        expect(dropPending({ a: true, b: false }, "a")).toEqual({ b: false });
    });
});
