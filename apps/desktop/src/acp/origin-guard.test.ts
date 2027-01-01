import { describe, expect, it, vi } from "vitest";

import type { GuardedSession } from "./origin-guard";
import { OriginGuard } from "./origin-guard";
import { Turn } from "./turn";

const CLAUDE = "@agentclientprotocol/claude-agent-acp";

const guarded = (turns: { current: Turn; last?: Turn }) => {
    const session = {
        agentKey: "a",
        agentLabel: "My agent",
        agentName: () => CLAUDE,
        agentSessionId: () => "native",
        changeOption: vi.fn(),
        current: () => turns.current,
        failTurn: vi.fn(),
        folder: "/work",
        isCodex: () => false,
        isFirst: () => true,
        isStopping: () => false,
        isTooOld: () => false,
        isWithoutProject: () => false,
        lastAtWork: () => turns.last,
        log: vi.fn(),
        maySearchTheWeb: () => false,
        offered: () => { return {}; },
        stopAgent: vi.fn(),
        stopTurn: vi.fn(),
    } satisfies GuardedSession;
    const guard = new OriginGuard(session, { firstParty: false, hasToAsk: false });

    guard.mode.identify(CLAUDE);
    guard.mode.opened("native");

    return { guard, session };
};
const turnOf = (heldTo?: "api_key"): Turn => {
    const turn = new Turn("x");

    turn.leave();

    if (heldTo !== undefined) {
        turn.holdToAsking(heldTo);
    }

    return turn;
};
const LEFT = { currentModeId: "acceptEdits", sessionUpdate: "current_mode_update" };

describe("an agent that leaves its asking mode while the next prompt still waits to go to it", () => {
    it("is stopped in what it goes on with after a prompt nobody typed, and the turn that waits is left alone", () => {
        const current = new Turn("next");
        const { guard, session } = guarded({ current, last: turnOf("api_key") });

        guard.hearMode(LEFT);

        expect(session.stopAgent).toHaveBeenCalledOnce();
        expect(session.stopTurn).not.toHaveBeenCalled();
        expect(current.originRefusal).toBeUndefined();
    });

    it("goes on after a prompt the person typed", () => {
        const { guard, session } = guarded({ current: new Turn("next"), last: turnOf() });

        guard.hearMode(LEFT);

        expect(session.stopAgent).not.toHaveBeenCalled();
    });
});
