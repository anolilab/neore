import { describe, expect, it } from "vitest";

import { buildRuleFileDiff } from "./rule-file-proposal";

const labels = { always: "Always", auto: "When needed", glob: "When files match" };
const file = { content: "Use tabs.", id: "style", mode: "always" as const, title: "Style" };

describe("a rule-file suggestion's diff", () => {
    it("shows only the parts that differ, and writes out what would not be seen", () => {
        const { changes, hidden } = buildRuleFileDiff(file, { ...file, content: "Use spaces.\u{200B}", globs: ["**/*.ts"], mode: "glob" }, labels);

        expect(changes.map((change) => change.field)).toStrictEqual(["mode", "patterns", "content"]);
        expect(hidden).toBe(1);
        expect(changes.at(-1)?.lines).toContainEqual({ kind: "added", text: "Use spaces.⟨U+200B⟩" });
    });

    it("shows a hidden character written in place of its own code point as a change", () => {
        const { changes, hidden } = buildRuleFileDiff({ ...file, content: "Use ⟨U+200B⟩." }, { ...file, content: "Use \u{200B}." }, labels);

        expect(changes[0]?.lines.map((line) => line.kind)).toStrictEqual(["removed", "added"]);
        expect(hidden).toBe(1);
    });

    it("shows a new file whole and a removed one whole", () => {
        expect(buildRuleFileDiff(undefined, file, labels).changes.map((change) => change.field)).toStrictEqual(["title", "mode", "content"]);
        expect(buildRuleFileDiff(file, undefined, labels).changes.map((change) => change.field)).toStrictEqual(["title", "mode", "content"]);
    });
});
