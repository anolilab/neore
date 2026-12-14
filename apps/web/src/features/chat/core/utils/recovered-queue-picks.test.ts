import { describe, expect, it } from "vitest";

import { clearPromptQueues } from "../stores/prompt-queue-session";
import { draftKeyOf, keepRecoveredPicks, recoveredPicksGeneration, takeRecoveredPicks } from "./recovered-queue-picks";

const PICKS = { model: "other/model", searchMode: "academic" } as const;
const DRAFT = draftKeyOf("dig deeper", []);

describe("the picks a failed queued send leaves for its draft", () => {
    it("hands them to the next send of the same draft on that thread, once", () => {
        keepRecoveredPicks("t-1", DRAFT, PICKS);

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual(PICKS);
        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({});
    });

    it("does not hand them to another draft in the thread: other text, or the same text with other files", () => {
        keepRecoveredPicks("t-1", draftKeyOf("", [{ fileId: "file-1", id: "a" }]), PICKS);

        expect(takeRecoveredPicks("t-1", draftKeyOf("", [{ fileId: "file-2", id: "b" }]))).toEqual({});

        keepRecoveredPicks("t-1", DRAFT, PICKS);

        expect(takeRecoveredPicks("t-1", draftKeyOf("something else", []))).toEqual({});
    });

    it("loses them when the session ends, so an account switch cannot hand them to a matching send in the same thread", () => {
        keepRecoveredPicks("t-1", DRAFT, PICKS);
        clearPromptQueues();

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({});
    });

    it("writes nothing for a send that began under a session that has ended since", () => {
        const startedIn = recoveredPicksGeneration();

        clearPromptQueues();
        keepRecoveredPicks("t-1", DRAFT, PICKS, startedIn);

        expect(takeRecoveredPicks("t-1", DRAFT)).toEqual({});
    });
});
