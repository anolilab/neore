import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { MAX_ENABLED_SKILLS } from "../skills/constants";
import { botSkillIds, inSkillSet, normalizeSkillSelection } from "./skill-selection";

describe(botSkillIds, () => {
    const enabled = ["a", "b", "c"];

    it("keeps the enabled list without a selection", () => {
        expect(botSkillIds(undefined, enabled)).toEqual(["a", "b", "c"]);
    });

    it("drops `exclude` and puts `include` first in shared mode", () => {
        expect(botSkillIds({ exclude: ["b"], include: ["x", "c"], mode: "shared" }, enabled)).toEqual(["x", "c", "a"]);
    });

    it("lists only `include` in only mode, whatever is enabled", () => {
        expect(botSkillIds({ exclude: ["x"], include: ["x"], mode: "only" }, enabled)).toEqual(["x"]);
        expect(botSkillIds({ exclude: [], include: [], mode: "only" }, enabled)).toEqual([]);
    });

    it("cuts at the run's skill limit, includes first", () => {
        const many = Array.from({ length: MAX_ENABLED_SKILLS }, (_, index) => `e${index}`);
        const ids = botSkillIds({ exclude: [], include: ["x"], mode: "shared" }, many);

        expect(ids).toHaveLength(MAX_ENABLED_SKILLS);
        expect(ids[0]).toBe("x");
    });
});

describe(normalizeSkillSelection, () => {
    it("drops repeats, never excludes an included skill, and keeps no exclusions in only mode", () => {
        expect(normalizeSkillSelection({ exclude: ["a", "a", "b"], include: ["b", "b"], mode: "shared" })).toEqual({
            exclude: ["a"],
            include: ["b"],
            mode: "shared",
        });
        expect(normalizeSkillSelection({ exclude: ["a"], include: ["b"], mode: "only" })).toEqual({ exclude: [], include: ["b"], mode: "only" });
    });
});

describe("the runs that resolve skills", () => {
    const CALLS = /runQuery\(internal\.skills\.executor\.resolveSkillsForRun, \{[^}]*\}/gu;

    it("each name the thread whose bot narrows them", () => {
        for (const file of ["../chat/execute.ts", "../sub-agents/execute.ts"]) {
            const calls = readFileSync(resolve(import.meta.dirname, file), "utf8").match(CALLS) ?? [];

            expect(calls.length, file).toBeGreaterThan(0);

            for (const call of calls) {
                expect(call, file).toContain("botThreadId:");
            }
        }
    });
});

describe(inSkillSet, () => {
    it("holds an included skill whatever its state, and an enabled one shared mode does not exclude", () => {
        const shared = { exclude: ["b"], include: ["x"], mode: "shared" as const };

        expect(inSkillSet(shared, "x", false)).toBe(true);
        expect(inSkillSet(shared, "a", true)).toBe(true);
        expect(inSkillSet(shared, "a", false)).toBe(false);
        expect(inSkillSet(shared, "b", true)).toBe(false);
        expect(inSkillSet({ ...shared, mode: "only" }, "a", true)).toBe(false);
    });
});
