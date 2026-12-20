import { describe, expect, it } from "vitest";

import { startRefusalText, WORKTREE_UNAVAILABLE_CODE } from "./start-refusal";

const t = ((strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values)) as never;

describe(startRefusalText, () => {
    it("words the worktree refusal in the person's language, not as the backend's English sentence", () => {
        const error = Object.assign(new Error("That computer cannot run this thread in its own worktree. Something else."), {
            data: { code: WORKTREE_UNAVAILABLE_CODE },
        });

        expect(startRefusalText(error, t)).toBe(
            "That computer cannot run this thread in its own worktree. Update the Neore app on it, or start the thread from a computer that can.",
        );
    });

    it("keeps any other refusal as the backend worded it, and has a sentence for an error with no words", () => {
        expect(startRefusalText(new Error("That computer is not online."), t)).toBe("That computer is not online.");
        expect(startRefusalText({}, t)).toBe("The agent could not be started on that computer.");
        expect(startRefusalText(undefined, t)).toBe("The agent could not be started on that computer.");
    });
});
