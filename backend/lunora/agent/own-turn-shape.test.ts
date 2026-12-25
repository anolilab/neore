import { describe, expect, it } from "vitest";

import { docsToModelMessages } from "./mapping";
import { isOwnTurnRow, ownTurnOf, ownTurnRowContent } from "./own-turn-shape";
import { toUIMessages } from "./ui-messages";

const row = {
    _creationTime: 1,
    _id: "own",
    order: 1,
    status: "success",
    stepOrder: 0,
    threadId: "t",
    tool: false,
    ...ownTurnRowContent({ agentLabel: "Claude Code" }),
};

describe("the own-turn divider", () => {
    it("is shown as a divider that names the agent, and to no model", () => {
        expect(toUIMessages([row] as never)[0]).toMatchObject({
            parts: [{ data: { agentLabel: "Claude Code" }, id: "own", type: "data-ownTurn" }],
            role: "system",
        });
        expect(docsToModelMessages([row] as never)).toStrictEqual([]);
    });

    it("is the empty system row alone: neither a message that carries the marker nor a marker of another shape", () => {
        expect(isOwnTurnRow(row)).toBe(true);
        expect(isOwnTurnRow({ ...row, message: { content: "hi", role: "assistant" } })).toBe(false);
        expect(ownTurnOf({ providerMetadata: { neoreOwnTurn: { agentLabel: 5 } } })).toBeUndefined();
        expect(ownTurnOf({ providerMetadata: { neoreOwnTurn: null } })).toBeUndefined();
        expect(ownTurnOf({})).toBeUndefined();
    });
});
