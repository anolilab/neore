import { describe, expect, it } from "vitest";

import { clearPromptQueues } from "../stores/prompt-queue-session";
import { keepRecoveredPicks, recoveredPicksGeneration, takeRecoveredPicks } from "./recovered-queue-picks";

const PICKS = { model: "other/model", searchMode: "academic" } as const;

describe("the picks a failed queued send leaves for its draft", () => {
    it("hands them to the next send of the same draft on that thread, once", () => {
        keepRecoveredPicks("t-1", "dig deeper", PICKS);

        expect(takeRecoveredPicks("t-1", "dig deeper")).toEqual(PICKS);
        expect(takeRecoveredPicks("t-1", "dig deeper")).toEqual({});
    });

    it("loses them when the session ends, so an account switch cannot hand them to a matching send in the same thread", () => {
        keepRecoveredPicks("t-1", "dig deeper", PICKS);
        clearPromptQueues();

        expect(takeRecoveredPicks("t-1", "dig deeper")).toEqual({});
    });

    it("writes nothing for a send that began under a session that has ended since", () => {
        const startedIn = recoveredPicksGeneration();

        clearPromptQueues();
        keepRecoveredPicks("t-1", "dig deeper", PICKS, startedIn);

        expect(takeRecoveredPicks("t-1", "dig deeper")).toEqual({});
    });
});
