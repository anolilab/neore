/** A switch to another agent carries the words the person added to a coding agent's turn, as theirs and in place, not in the agent's own text. */
import { describe, expect, it } from "vitest";

import { turnsOfRow } from "./handoff-source";

const reply = (text: string, hostSteers?: { at: number; words: string }[]) => {
    return {
        message: { content: [{ text, type: "text" }], role: "assistant" },
        providerMetadata: { neore: { ...(hostSteers && { hostSteers }) } },
    } as never;
};

describe("the turns of a coding agent's reply", () => {
    it("are one assistant turn when nobody added words to it", () => {
        expect(turnsOfRow(reply("on it and then done"))).toEqual([{ role: "assistant", text: "on it and then done" }]);
    });

    it("hand the person's added words on as a turn of theirs, between the agent's text before and after", () => {
        const turns = turnsOfRow(reply("on it and then done", [{ at: 5, words: "go left" }]));

        expect(turns).toEqual([
            { role: "assistant", text: "on it" },
            { role: "user", text: "[Added while the agent was working] go left" },
            { role: "assistant", text: "and then done" },
        ]);
    });

    it("keep the words of a reply that has no text of its own", () => {
        expect(turnsOfRow(reply("", [{ at: 0, words: "go left" }]))).toEqual([{ role: "user", text: "[Added while the agent was working] go left" }]);
    });
});
