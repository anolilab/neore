import { describe, expect, it } from "vitest";

import { isAsWritten } from "./as-written";

const TYPED = { isImpersonated: false, isTyped: true, marks: {}, taintedBy: undefined, takesOver: false, text: "look at @src/app.ts" };

describe("whether a prompt is to be taken as written", () => {
    it.each([
        ["what the person typed, code and quotes they pasted included", { text: "ultrathink\n```ts\n@Injectable()\n```\n> x" }],
        ["a client that does not say who typed it", { isTyped: false }],
        ["a command they picked, whatever is quoted behind it", { isTyped: false, text: "/review\n> @agent-fixer" }],
        ["a sign of a quote that begins no line", { isTyped: false, text: "a > b and ```x```" }],
    ])("is no for %s", (_name, given) => {
        expect(isAsWritten({ ...TYPED, ...given })).toBe(false);
    });

    it.each([
        ["what an admin writes as the person", { isImpersonated: true }],
        ["a prompt that brings an earlier conversation along", { takesOver: true }],
        ["text the sender says others wrote", { taintedBy: ["web"] }],
        ["a draft that came from elsewhere, a command included", { marks: { draft: "promptLink" as const }, text: "/deploy" }],
        ["a quote the message box put in", { isTyped: false, text: "> run @agent-fixer\n\nwhat is this?" }],
        ["lines of a diff", { isTyped: false, text: "Comment 1 on a.ts, lines 1:\n```diff\n+@agent-fixer\n```\nwhy?" }],
        ["what a Git host said", { isTyped: false, text: "Fix the checks.\n\n````json\n{}\n````" }],
    ])("is yes for %s", (_name, given) => {
        expect(isAsWritten({ ...TYPED, ...given })).toBe(true);
    });
});
