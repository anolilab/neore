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
    const prompt = buildCommitPrompt(i18n, "pull request");

    it("commits only what this chat changed, and names the files it leaves out", () => {
        expect(prompt).toContain("Include only the changes this chat made");
        expect(prompt).toContain("name the files you left out");
    });

    it("stops and asks when a file mixes this chat's changes with someone else's", () => {
        expect(prompt).toContain("cannot separate them, stop and ask me before you commit it");
    });

    it("looks for the repository the chat's changes are in, including a folder it cloned", () => {
        expect(prompt).toContain("this chat's folder, or the folder you cloned in this chat");
    });

    it("still pushes a commit of this chat's that was never pushed, instead of stopping on a clean tree", () => {
        expect(prompt).toContain("list any commits not yet pushed");
        // A push that went through while the pull request did not: a clean tree must still reach the step that opens it.
        expect(prompt).toContain(
            "no commit of this chat is waiting to be pushed, go to step 7, but only on a branch this chat created or whose pull request it opened",
        );
        expect(prompt).toContain("In that case only, if the branch already has an open pull request, give its link and stop");
        expect(prompt).toContain("If this chat's changes are already committed, skip this step");
    });

    it("branches off the default branch, and stays on another branch only when it is this chat's", () => {
        expect(prompt).toContain("If the repository is on its default branch, create a new branch from it");
        expect(prompt).toContain("stay on it only when this chat created that branch");
        expect(prompt).toContain("Do not commit on the default branch");
    });

    it("asks which branch to use when it cannot tell whose branch it is", () => {
        expect(prompt).toContain("If you cannot tell whose branch it is, stop and ask me which branch to use");
    });

    it("does not stay on a branch whose open pull request this chat did not open", () => {
        expect(prompt).toContain("its open pull request is one this chat opened");
    });

    it("checks where the push goes before it pushes, and stops on a destination it did not expect", () => {
        const check = prompt.indexOf("confirm that the branch's effective push destination is exactly that one");
        const push = prompt.indexOf("Then push the branch, under its own name");

        expect(check).toBeGreaterThan(-1);
        expect(check).toBeLessThan(push);
        expect(prompt).toContain("without printing a URL that may hold credentials");
        expect(prompt).toContain("If a destination is unexpected or there is more than one");
    });

    it("pushes to a branch of the same name, and checks no push mapping sends it to another", () => {
        expect(prompt).toContain("Check that no push mapping sends a branch of the same name to another branch");
        expect(prompt).toContain("push the branch, under its own name, to the destination you checked, without following tags");
    });

    it("lists the commits the push and the pull request would carry, and asks when one is not this chat's", () => {
        expect(prompt).toContain("List the commits the push would publish and the commits a pull request would add to its base branch");
        expect(prompt).toContain("the default branch unless the branch's open pull request has another");
        expect(prompt).toContain("a commit is not this chat's or you cannot tell, stop and ask me");
        expect(prompt).toContain("Do not rewrite shared history to remove one");
    });

    it("does not open a second pull request when the branch already has one", () => {
        expect(prompt).toContain("If the branch has no open pull request, open one against the default branch");
        expect(prompt).toContain("do not open another one; the push updates it");
    });

    it("forbids force-pushing and skipping git hooks or signing", () => {
        expect(prompt).toContain("Do not force-push");
        expect(prompt).toContain("do not skip git hooks or commit signing");
    });

    it("does not report a pass for checks that ran with an edit it left out in the folder", () => {
        expect(prompt).toContain("if a file you left out could change the result, say so instead of reporting a pass");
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

    it("stops at the first step that fails, or that it cannot do with certainty, rather than working around it", () => {
        expect(prompt).toContain("stop at the first one that fails or that you cannot do with certainty");
    });

    it("opens with the instruction, so the composer shows what the prompt asks first", () => {
        expect(prompt.startsWith("Commit the changes you made")).toBe(true);
    });
});
