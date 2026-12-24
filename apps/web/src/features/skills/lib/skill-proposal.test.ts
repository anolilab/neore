import { describe, expect, it } from "vitest";

import { revealHidden } from "@/lib/reveal-hidden";

import { getSkillFormDefaults } from "./skill-form";
import { buildSuggestionDiff, toSuggestionArgs } from "./skill-proposal";

const skill = {
    config: { additionalTools: ["webSearch"], searchMode: "web" },
    description: "d",
    instructions: "Be brief.\n",
    name: "Skill",
    slug: "skill",
};

describe("the suggestion a form sends", () => {
    it("carries the instructions only when the words differ, and the tools as they are", () => {
        const unchanged = toSuggestionArgs(getSkillFormDefaults(skill), skill);

        expect(unchanged).not.toHaveProperty("instructions");
        expect(unchanged).not.toHaveProperty("note");
        expect(unchanged.baseVersion).toBe(1);
        expect(toSuggestionArgs(getSkillFormDefaults(skill), { ...skill, currentVersion: 4 }).baseVersion).toBe(4);
        expect(unchanged.config).toStrictEqual({ additionalTools: ["webSearch"], searchMode: "web" });

        const changed = toSuggestionArgs({ ...getSkillFormDefaults(skill), instructions: "Be long.", note: " why " }, skill);

        expect(changed).toMatchObject({ instructions: "Be long.", note: "why" });
    });
});

describe("the review's diff", () => {
    it("writes out characters that would not be seen, and counts them", () => {
        expect(revealHidden("a\u{200B}b\u{202E}c")).toStrictEqual({ count: 2, text: "a⟨U+200B⟩b⟨U+202E⟩c" });
        expect(revealHidden("plain\n\ttext 🙂")).toStrictEqual({ count: 0, text: "plain\n\ttext 🙂" });

        const { changes, hidden } = buildSuggestionDiff({ instructions: "ok" }, { instructions: "ok\u{E0041}" });

        expect(hidden).toBe(1);
        expect(changes[0]!.lines).toStrictEqual([
            { kind: "removed", text: "ok" },
            { kind: "added", text: "ok⟨U+E0041⟩" },
        ]);
    });

    it("shows a hidden character written in place of its own code point as a change", () => {
        const { changes, hidden } = buildSuggestionDiff({ instructions: "Use ⟨U+200B⟩." }, { instructions: "Use \u{200B}." });

        expect(changes[0]?.lines.map((line) => line.kind)).toStrictEqual(["removed", "added"]);
        expect(hidden).toBe(1);
    });

    it("gives each changed setting and the tool list a line of its own, and leaves the rest out", () => {
        const { changes } = buildSuggestionDiff(
            { config: { additionalTools: ["a"], preferredModel: "m1" }, instructions: "same", variables: [{ name: "x" }] },
            { config: { additionalTools: ["a", "b"], preferredModel: "m2" }, variables: [{ name: "x", required: true }] },
        );

        expect(changes.map((change) => change.field)).toStrictEqual(["variables", "preferredModel", "tools"]);
    });

    it("never reads two different variables as the same, nor one as two", () => {
        const pairs: [object, object][] = [
            [
                { defaultValue: "x", description: "y", name: "tone" },
                { defaultValue: "x (y)", name: "tone" },
            ],
            [{ name: "a", required: true }, { name: "a*" }],
            [{ name: "a" }, { defaultValue: "\nb", name: "a" }],
        ];

        for (const [before, after] of pairs) {
            const { changes } = buildSuggestionDiff({ variables: [before] as never }, { variables: [after] as never });

            expect(changes.map((change) => change.field)).toStrictEqual(["variables"]);
            expect(changes[0]!.lines).toHaveLength(2);
        }
    });

    it("shows nothing for a suggestion that leaves a part out", () => {
        expect(buildSuggestionDiff({ instructions: "same" }, {}).changes).toStrictEqual([]);
    });
});
