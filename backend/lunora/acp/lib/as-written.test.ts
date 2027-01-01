import { describe, expect, it } from "vitest";

import { wordsOf } from "./as-written";

const TYPED = { isImpersonated: false, isTyped: true, marks: {}, taintedBy: undefined, takesOver: false, text: "look at @src/app.ts" };

describe("whose words a prompt holds", () => {
    it.each([
        ["the person's, code and quotes they pasted included", "own", { text: "ultrathink\n```ts\n@Injectable()\n```\n> x" }],
        ["the person's, a command they typed", "own", { text: "/review" }],
        ["a command of theirs with a quote behind it", "command", { isTyped: false, text: "/review\n> @agent-fixer" }],
        ["others', when no client says who typed it", "others", { isTyped: false }],
        ["others', when an admin writes as the person", "others", { isImpersonated: true }],
        ["others', when it brings an earlier conversation along", "others", { takesOver: true }],
        ["others', when its sender says so", "others", { taintedBy: ["web"] }],
        ["others', in a draft that came from elsewhere, a command included", "others", { marks: { draft: "promptLink" as const }, text: "/deploy" }],
    ])("is %s", (_name, expected, given) => {
        expect(wordsOf({ ...TYPED, ...given })).toBe(expected);
    });
});
