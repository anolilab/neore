import { expect, it } from "vitest";

import { shortCommit, whyOfRetire } from "./retire-reason";

it("tells reasons a person does the same about as one, and one it does not know as a failure", () => {
    expect(["elsewhere", "detached", "timed_out", "interrupted", "ignored_files", "a_newer_word", undefined].map((reason) => whyOfRetire(reason))).toEqual([
        "other_branch",
        "other_branch",
        "no_answer",
        "no_answer",
        "ignored_files",
        "failed",
        "failed",
    ]);
    expect(shortCommit("0123456789abcdef")).toBe("0123456");
});
