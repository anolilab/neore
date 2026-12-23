import { describe, expect, it } from "vitest";

import { readStackMergeInput } from "./stack-merge-details";

const sha = (char: string): string => char.repeat(40);
const stack = {
    baseBranch: "main",
    baseSha: sha("0"),
    pullRequests: [
        { headSha: sha("1"), number: 6 },
        { headSha: sha("a"), number: 7 },
    ],
    stackNumber: 9,
};

describe(readStackMergeInput, () => {
    it("reads every pull request a stack merge call lands, with its head, and the base", () => {
        expect(readStackMergeInput({ headSha: sha("a"), number: 7, repository: "octo/hello", stack })).toEqual({
            baseBranch: "main",
            baseSha: sha("0"),
            number: 7,
            pullRequests: stack.pullRequests,
            repository: "octo/hello",
        });
    });

    it.each([
        ["a plain merge", { headSha: sha("a") }],
        ["an empty list", { headSha: sha("a"), stack: { ...stack, pullRequests: [] } }],
        ["a pull request without its head", { headSha: sha("a"), stack: { ...stack, pullRequests: [{ number: 6 }] } }],
        ["a base that is not a commit", { headSha: sha("a"), stack: { ...stack, baseSha: "main" } }],
    ])("shows no stack card for %s", (_name, input) => {
        expect(readStackMergeInput(input)).toBeNull();
    });
});
