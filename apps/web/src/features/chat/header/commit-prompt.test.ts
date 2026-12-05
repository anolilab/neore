import { describe, expect, it, vi } from "vitest";

import { buildCommitPrompt } from "./commit-prompt";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted): the message keeps its text.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const i18n = { _: (descriptor: { id?: string }) => descriptor.id ?? "" } as never;

describe(buildCommitPrompt, () => {
    const prompt = buildCommitPrompt(i18n);

    it("commits only what this chat changed, and names the files it leaves out", () => {
        expect(prompt).toContain("Include only the changes this chat made");
        expect(prompt).toContain("name the files you left out");
    });

    it("branches off the default branch, but stays on a branch the chat is already on", () => {
        expect(prompt).toContain("If the folder is on the repository's default branch, create a new branch from it");
        expect(prompt).toContain("If it is on any other branch, stay on that branch");
        expect(prompt).toContain("Do not commit on the default branch");
    });

    it("does not open a second pull request when the branch already has one", () => {
        expect(prompt).toContain("If the branch has no open pull request, open one against the default branch");
        expect(prompt).toContain("do not open another one; the push updates it");
    });

    it("forbids force-pushing and skipping git hooks or signing", () => {
        expect(prompt).toContain("Do not force-push");
        expect(prompt).toContain("do not skip git hooks or commit signing");
    });

    it("runs the checks before committing, not after", () => {
        const checks = prompt.indexOf("Run the project's tests or checks locally");
        const commit = prompt.indexOf("Commit with a message you write");

        expect(checks).toBeGreaterThan(-1);
        expect(checks).toBeLessThan(commit);
    });

    it("has the agent write the commit message and the pull request text", () => {
        expect(prompt).toContain("Commit with a message you write");
        expect(prompt).toContain("with a title and a description you write");
    });

    it("stops at the first step that fails rather than working around it", () => {
        expect(prompt).toContain("stop at the first one that fails");
    });

    it("opens with the instruction, so the composer shows what the prompt asks first", () => {
        expect(prompt.startsWith("Commit the changes you made")).toBe(true);
    });
});
