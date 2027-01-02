/**
 * A message that arrives before its session is open (`early-sends.ts`, acp-agent-host.md §4.6): it runs once
 * when the session opens, and ends its stream with an error when the session never opens, the envelope expires
 * first, or the turn is stopped.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HELD } from "./commands";
import { CONTEXT_CHANGED, CONTEXT_SWITCHED_OFF, EarlySends, HANDOFF_OPEN_WAIT_MS, LEFT_BEHIND, NEVER_OPENED, NOT_OPEN_HERE, UNKNOWN_SESSION_WAIT_MS } from "./early-sends";
import type { OriginCall } from "./origin-prompts";
import type { SessionStatus } from "./types";

const ONLY_THE_WORD = /^project_untrusted$/u;
const ONLY_THE_LATE_WORD = /^unattended_late$/u;

interface Rig {
    early: EarlySends;
    ended: { error?: string; originRefusal?: string; reason: string; turnId: string }[];
    finished: string[];
    held: { threadId: string; turnId: string; user: string }[];
    /** Whether the backend was told of each end that the agent never got the message. */
    neverSent: (boolean | undefined)[];
    sent: { context?: string; holdToAsking?: boolean; keepStanding?: boolean; keyWords?: boolean; origin?: OriginCall; sessionId: string; text: string; turnId: string }[];
    setStatus: (sessionId: string, status: SessionStatus | undefined) => void;
}

const rig = (overrides: { contextAllowed?: () => boolean; guidanceEpoch?: () => number; isLost?: (sessionId: string) => boolean; sendFails?: boolean } = {}): Rig => {
    const statuses = new Map<string, SessionStatus>();
    const result: Rig = {
        early: undefined as unknown as EarlySends,
        ended: [],
        finished: [],
        held: [],
        neverSent: [],
        sent: [],
        setStatus: (sessionId, status) => {
            if (status === undefined) {
                statuses.delete(sessionId);
            } else {
                statuses.set(sessionId, status);
            }
        },
    };

    result.early = new EarlySends({
        contextAllowed: overrides.contextAllowed,
        finished: (callId) => {
            result.finished.push(callId);
        },
        guidanceEpoch: overrides.guidanceEpoch,
        isLost: overrides.isLost,
        log: () => undefined,
        observer: {
            turnEnded: (_sessionId, turnId, reason, error, { neverSent, originRefusal } = {}) => {
                result.neverSent.push(neverSent);
                result.ended.push({ turnId, ...error !== undefined && { error }, ...originRefusal !== undefined && { originRefusal }, reason });
            },
            turnHeld: (_sessionId, turnId, user, threadId) => {
                result.held.push({ threadId, turnId, user });
            },
        },
        send: (sessionId, text, { context, holdToAsking, keepStanding, keyWords, origin, turnId }) => {
            if (overrides.sendFails === true) {
                throw new Error("8 prompts are already waiting");
            }

            result.sent.push({ ...context !== undefined && { context }, ...holdToAsking !== undefined && { holdToAsking }, ...keepStanding !== undefined && { keepStanding }, ...keyWords !== undefined && { keyWords }, ...origin !== undefined && { origin }, sessionId, text, turnId });
        },
        statusOf: (sessionId) => statuses.get(sessionId),
    });

    return result;
};

const call = (callId: string, expiresAt = Date.now() + 60_000) => {
    return { callId, expiresAt, origin: undefined, threadId: "t1" };
};
const message = (turnId = "u1") => {
    return { sessionId: "s1", text: "fix it", turnId };
};

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("a message an API key sent", () => {
    const origin: OriginCall = { callId: "c1", kind: "api_key", name: "CI", startsChat: false, switchId: "on-1" };

    it("is handed to an open session with its origin, and to one that opens later", () => {
        const subject = rig();

        subject.setStatus("s1", "idle");
        subject.early.submit(message("u1"), { ...call("c1"), origin });
        subject.setStatus("s1", "starting");
        subject.early.submit(message("u2"), { ...call("c2"), origin });
        subject.early.opened("s1");

        expect(subject.sent).toEqual([{ ...message("u1"), origin }, { ...message("u2"), origin }]);
    });
});

describe("Continue", () => {
    it("says that it is taken as the prompt before it to an open session, and to one that opens later", () => {
        const subject = rig();

        subject.setStatus("s1", "idle");
        subject.early.submit({ ...message("u1"), holdToAsking: true, keepStanding: true }, call("c1"));
        subject.setStatus("s1", "starting");
        subject.early.submit({ ...message("u2"), holdToAsking: true, keepStanding: true }, call("c2"));
        subject.early.opened("s1");

        expect(subject.sent).toEqual([{ ...message("u1"), holdToAsking: true, keepStanding: true }, { ...message("u2"), holdToAsking: true, keepStanding: true }]);
    });
});

describe("a message that brings a key's words", () => {
    it("says so to an open session, and to one that opens later", () => {
        const subject = rig();

        subject.setStatus("s1", "idle");
        subject.early.submit({ ...message("u1"), keyWords: true }, call("c1"));
        subject.setStatus("s1", "starting");
        subject.early.submit({ ...message("u2"), keyWords: true }, call("c2"));
        subject.early.opened("s1");

        expect(subject.sent).toEqual([{ ...message("u1"), keyWords: true }, { ...message("u2"), keyWords: true }]);
    });
});

describe("a message for a session that is not open", () => {
    it.each<[string, (subject: Rig) => void]>([
        ["is stopped", ({ early }) => early.cancel("s1", "u1")],
        ["waited too long", () => vi.advanceTimersByTime(60_000)],
        ["waited for a session that did not open", ({ early }) => early.failed("s1", "no")],
        ["was not taken by its session", ({ early }) => early.opened("s1")],
    ])("is told never to have reached the agent when it %s", (_case, happen) => {
        const subject = rig({ sendFails: true });

        subject.setStatus("s1", "starting");
        subject.early.submit(message(), call("c1"));
        happen(subject);

        expect(subject.neverSent).toEqual([true]);
    });

    it("is held while the session is starting, with its turn opened at once, and runs once when it opens", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");

        expect(subject.early.submit(message(), call("c1"))).toBe(HELD);
        expect(subject.held).toEqual([{ threadId: "t1", turnId: "u1", user: "fix it" }]);
        expect(subject.sent).toEqual([]);

        subject.early.opened("s1");
        expect(subject.sent).toEqual([message()]);
        expect(subject.finished).toEqual(["c1"]);

        // Opened again (a restart's replay): nothing is left to run twice.
        subject.early.opened("s1");
        expect(subject.sent).toHaveLength(1);
    });

    it("is held for a session this computer has not heard of yet, as when the send is claimed before the start", () => {
        const subject = rig();

        expect(subject.early.submit(message(), call("c1"))).toBe(HELD);

        subject.setStatus("s1", "idle");
        subject.early.opened("s1");
        expect(subject.sent).toEqual([message()]);
    });

    it("waits for a start that fetches the work of another computer as long as that may take, before and after it was heard of", () => {
        const subject = rig();

        subject.early.submit(message("u1"), call("c1"));
        subject.early.expect("s1", HANDOFF_OPEN_WAIT_MS);
        subject.early.submit(message("u2"), call("c2"));
        vi.advanceTimersByTime(HANDOFF_OPEN_WAIT_MS - 1000);
        expect(subject.ended).toEqual([]);

        subject.early.opened("s1");
        expect(subject.sent).toEqual([message("u1"), message("u2")]);
    });

    it("does not wait longer than that", () => {
        const subject = rig();

        subject.early.expect("s1", HANDOFF_OPEN_WAIT_MS);
        subject.early.submit(message(), call("c1"));
        vi.advanceTimersByTime(HANDOFF_OPEN_WAIT_MS + 1);
        expect(subject.ended).toEqual([{ error: NEVER_OPENED, reason: "failed", turnId: "u1" }]);
    });

    it("goes in the order it arrived", () => {
        const subject = rig();

        subject.early.submit(message("u1"), call("c1"));
        subject.early.submit(message("u2"), call("c2"));
        subject.early.opened("s1");
        expect(subject.sent.map((entry) => entry.turnId)).toEqual(["u1", "u2"]);
    });

    it("ends its stream with the reason when the session never opens", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1"));
        subject.early.failed("s1", "the agent exited with code 1");

        expect(subject.sent).toEqual([]);
        expect(subject.ended).toEqual([{ error: "the agent did not start, so the message was not sent: the agent exited with code 1", reason: "failed", turnId: "u1" }]);
        expect(subject.finished).toEqual(["c1"]);
    });

    it("ends its stream when its envelope expires before the session opens, and runs nothing after", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1", Date.now() + 30_000));
        vi.advanceTimersByTime(30_001);
        expect(subject.ended).toEqual([{ error: NEVER_OPENED, reason: "failed", turnId: "u1" }]);

        subject.early.opened("s1");
        expect(subject.sent).toEqual([]);
        expect(subject.finished).toEqual(["c1"]);
    });

    it("gives up on a session this computer never heard of after a short wait, not at the envelope's expiry", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1", Date.now() + 5 * 60_000));
        vi.advanceTimersByTime(UNKNOWN_SESSION_WAIT_MS + 1);

        expect(subject.ended).toEqual([{ error: NOT_OPEN_HERE, reason: "failed", turnId: "u1" }]);
        expect(subject.finished).toEqual(["c1"]);
    });

    it("keeps waiting to the envelope's expiry for a session that became known meanwhile", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1", Date.now() + 5 * 60_000));
        subject.setStatus("s1", "starting");
        vi.advanceTimersByTime(UNKNOWN_SESSION_WAIT_MS + 1);
        expect(subject.ended).toEqual([]);

        vi.advanceTimersByTime(5 * 60_000);
        expect(subject.ended).toEqual([{ error: NEVER_OPENED, reason: "failed", turnId: "u1" }]);
    });

    it("refuses at once, with the real reason, a message that follows a start that failed before the session existed", () => {
        const subject = rig();

        subject.early.failed("s1", "that folder is not approved");

        expect(() => subject.early.submit(message(), call("c1"))).toThrow("that folder is not approved");
        expect(subject.held).toEqual([]);

        // A later start of the same session clears it.
        subject.early.opened("s1");
        subject.setStatus("s1", "idle");
        expect(subject.early.submit(message(), call("c2"))).not.toBe(HELD);
    });

    it("says of a start refused over an API key why, to the messages of keys alone", () => {
        const subject = rig();
        const origin: OriginCall = { callId: "c1", kind: "api_key", name: "CI", startsChat: true, switchId: "on-1" };

        subject.early.submit(message(), { ...call("c1"), origin });
        subject.early.submit({ ...message(), turnId: "u2" }, call("c2"));
        subject.early.failed("s1", "it changed", { refusal: "project_untrusted" });

        expect(subject.ended).toMatchObject([{ originRefusal: "project_untrusted", turnId: "u1" }, { turnId: "u2" }]);
        expect(subject.ended[1]).not.toHaveProperty("originRefusal");
        expect(() => subject.early.submit(message(), { ...call("c3"), origin })).toThrow(ONLY_THE_WORD);
        expect(() => subject.early.submit(message(), call("c4"))).toThrow("the agent did not start: it changed");
    });

    it("says of a start called off for one kind of origin why, to the messages of that kind alone", () => {
        const subject = rig();
        const run: OriginCall = { callId: "c1", kind: "unattended", leaveBy: 5, name: "Nightly", source: "schedule", startsChat: true, switchId: "on-2" };
        const key: OriginCall = { callId: "c2", kind: "api_key", name: "CI", startsChat: false, switchId: "on-1" };

        subject.early.submit(message("u1"), { ...call("c1"), origin: run });
        expect(subject.early.holdsOther("s1", "unattended")).toBe(false);
        expect(subject.early.holdsOther("s1", "api_key")).toBe(true);
        subject.early.submit(message("u2"), { ...call("c2"), origin: key });
        expect(subject.early.holdsOther("s1", "unattended")).toBe(true);

        subject.early.failed("s1", "it was stopped", { kind: "unattended", refusal: "unattended_late", words: "It came too late." });

        expect(subject.ended).toMatchObject([
            { error: "the agent did not start, so the message was not sent: It came too late.", originRefusal: "unattended_late", turnId: "u1" },
            { error: "the agent did not start, so the message was not sent: it was stopped", turnId: "u2" },
        ]);
        expect(subject.ended[1]).not.toHaveProperty("originRefusal");
        // And to those that come after it.
        expect(() => subject.early.submit(message("u3"), { ...call("c3"), origin: key })).toThrow("the agent did not start: it was stopped");
        expect(() => subject.early.submit(message("u4"), { ...call("c4"), origin: run })).toThrow(ONLY_THE_LATE_WORD);
    });

    it("forgets a failed start once its envelope lifetime has passed", () => {
        const subject = rig();

        subject.early.failed("s1", "no agent");
        vi.advanceTimersByTime(5 * 60_000 + 1);

        const second = call("c1", Date.now() + 60_000);

        expect(subject.early.submit(message(), second)).toBe(HELD);
    });

    it("ends its stream, not runs, when the session opens after the envelope's expiry", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1", Date.now() + 30_000));
        // A clock that moved without the timer firing (the computer slept).
        vi.setSystemTime(Date.now() + 60_000);
        subject.early.opened("s1");

        expect(subject.sent).toEqual([]);
        expect(subject.ended).toMatchObject([{ reason: "failed", turnId: "u1" }]);
    });

    it("ends its stream with the agent's reason when the session cannot take it", () => {
        const subject = rig({ sendFails: true });

        subject.early.submit(message(), call("c1"));
        subject.early.opened("s1");

        expect(subject.ended).toMatchObject([{ error: expect.stringContaining("already waiting"), reason: "failed" }]);
        expect(subject.finished).toEqual(["c1"]);
    });

    it("is withdrawn by a stop for its turn, and ends cancelled", () => {
        const subject = rig();

        subject.early.submit(message(), call("c1"));

        expect(subject.early.cancel("s1", "other")).toBe(false);
        expect(subject.early.cancel("s1", "u1")).toBe(true);
        expect(subject.ended).toEqual([{ reason: "cancelled", turnId: "u1" }]);

        subject.early.opened("s1");
        expect(subject.sent).toEqual([]);
    });
});

describe("what is held", () => {
    const heldSessions = (subject: Rig): number => (subject.early as unknown as { held: Map<string, unknown> }).held.size;

    it("leaves no key behind for a session once its last message is gone", () => {
        const subject = rig();

        subject.early.submit(message("u1"), call("c1"));
        subject.early.submit({ ...message("u2"), sessionId: "s2" }, call("c2"));
        expect(heldSessions(subject)).toBe(2);

        subject.early.cancel("s1", "u1");
        expect(heldSessions(subject)).toBe(1);

        vi.advanceTimersByTime(61_000);
        expect(heldSessions(subject)).toBe(0);

        subject.early.submit(message("u3"), call("c3"));
        subject.early.opened("s1");
        expect(heldSessions(subject)).toBe(0);
    });
});

describe("a message for a session that is open or over", () => {
    it("is sent at once to an open session, held for none", () => {
        const subject = rig();

        subject.setStatus("s1", "idle");
        expect(subject.early.submit(message(), call("c1"))).toBe("accepted");
        expect(subject.sent).toEqual([message()]);
        expect(subject.held).toEqual([]);
    });

    it("is refused for a session that has ended", () => {
        const subject = rig();

        subject.setStatus("s1", "ended");
        expect(() => subject.early.submit(message(), call("c1"))).toThrow("this session has ended");
    });
});

describe("a message with account guidance", () => {
    const guided = (turnId = "u1") => {
        return { ...message(turnId), context: "GUIDANCE" };
    };

    it("is held with its guidance and delivers both when the session opens, the posted turn text staying the typed text", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");
        expect(subject.early.submit(guided(), call("c1"))).toBe(HELD);
        expect(subject.held).toEqual([{ threadId: "t1", turnId: "u1", user: "fix it" }]);
        expect(JSON.stringify(subject.held)).not.toContain("GUIDANCE");

        subject.early.opened("s1");
        expect(subject.sent).toEqual([{ context: "GUIDANCE", sessionId: "s1", text: "fix it", turnId: "u1" }]);
        expect(subject.finished).toEqual(["c1"]);
    });

    it("hands the guidance of each held message to its own turn, and none to a message that came without", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");
        subject.early.submit(guided("u1"), call("c1"));
        subject.early.submit(message("u2"), call("c2"));
        subject.early.submit({ ...message("u3"), context: "OTHER" }, call("c3"));
        subject.early.opened("s1");

        expect(subject.sent.map(({ context, turnId }) => [turnId, context])).toEqual([
            ["u1", "GUIDANCE"],
            ["u2", undefined],
            ["u3", "OTHER"],
        ]);
    });

    it("hands the guidance of a message for an open session straight to it", () => {
        const subject = rig();

        subject.setStatus("s1", "idle");
        expect(subject.early.submit(guided(), call("c1"))).toBe("accepted");
        expect(subject.sent).toEqual([{ context: "GUIDANCE", sessionId: "s1", text: "fix it", turnId: "u1" }]);
    });

    it("does not carry the guidance of a message that was cancelled or timed out, and never delivers it later", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");
        subject.early.submit(guided("u1"), call("c1"));
        subject.early.submit(guided("u2"), call("c2", Date.now() + 1000));
        subject.early.cancel("s1", "u1");
        vi.advanceTimersByTime(2000);
        subject.early.opened("s1");

        expect(subject.sent).toEqual([]);
        expect(subject.ended.map(({ turnId }) => turnId).toSorted((a, b) => a.localeCompare(b))).toEqual(["u1", "u2"]);
    });

    it("removes a held message that carries guidance, and fails its turn, when the switch goes off; others stay", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");
        subject.early.submit(guided("u1"), call("c1"));
        subject.early.submit(message("u2"), call("c2"));
        subject.early.withdrawContext("guidance was switched off");

        expect(subject.ended).toEqual([{ error: "guidance was switched off", reason: "failed", turnId: "u1" }]);
        expect(subject.finished).toEqual(["c1"]);

        subject.early.opened("s1");
        expect(subject.sent).toEqual([message("u2")]);
        expect(subject.finished).toEqual(["c1", "c2"]);
    });

    it("tells when the log no longer holds a withdrawn message, and rejects when it could not be written", async () => {
        const strict: (boolean | undefined)[] = [];
        let failWrite = false;
        const subject = rig();
        const early = new EarlySends({
            finished: async (_callId, asked) => {
                strict.push(asked);

                if (asked === true && failWrite) {
                    throw new Error("the command log could not be written");
                }
            },
            observer: { turnEnded: () => {}, turnHeld: () => {} },
            send: () => {},
            statusOf: () => "starting",
        });

        early.submit({ ...message("u1"), context: "GUIDANCE" }, call("c1"));
        await early.withdrawContext("off");
        expect(strict).toEqual([true]);

        early.submit({ ...message("u2"), context: "GUIDANCE" }, call("c2"));
        failWrite = true;
        await expect(early.withdrawContext("off")).rejects.toThrow("could not be written");
        expect(subject.sent).toEqual([]);
    });

    it("leaves nothing behind for a session whose only held message was withdrawn, and fails each turn once", () => {
        const subject = rig();

        subject.setStatus("s1", "starting");
        subject.early.submit(guided("u1"), call("c1"));
        subject.early.withdrawContext("off");
        subject.early.withdrawContext("off");
        vi.advanceTimersByTime(10 * 60_000);
        subject.early.opened("s1");

        expect(subject.ended).toHaveLength(1);
        expect(subject.sent).toEqual([]);
    });
});

describe("a held message with account guidance, when its session opens", () => {
    it("is handed over only while the switch is still on, judged as it is released", () => {
        let allowed = true;
        const subject = rig({ contextAllowed: () => allowed });

        subject.setStatus("s1", "starting");
        subject.early.submit({ ...message("u1"), context: "GUIDANCE" }, call("c1"));
        subject.early.submit({ ...message("u2"), context: "GUIDANCE" }, call("c2"));
        subject.early.submit(message("u3"), call("c3"));

        // The switch went off (or a pairing reset it) after the messages were held and before the session opened.
        allowed = false;
        subject.early.opened("s1");

        expect(subject.sent).toEqual([message("u3")]);
        expect(subject.ended.map(({ error, turnId }) => [turnId, error])).toEqual([
            ["u1", CONTEXT_SWITCHED_OFF],
            ["u2", CONTEXT_SWITCHED_OFF],
        ]);
        expect(subject.finished).toEqual(["c1", "c2", "c3"]);
    });

    it("is not handed over when the consent it was accepted under has changed, though the switch is on again", () => {
        let epoch = 4;
        const subject = rig({ contextAllowed: () => true, guidanceEpoch: () => epoch });

        subject.setStatus("s1", "starting");
        subject.early.submit({ ...message("u1"), context: "GUIDANCE" }, { ...call("c1"), guidanceEpoch: 4 });
        subject.early.submit({ ...message("u2"), context: "GUIDANCE" }, { ...call("c2"), guidanceEpoch: 4 });
        subject.early.submit(message("u3"), { ...call("c3"), guidanceEpoch: 4 });

        // Off and on again, or a re-pairing of the server, moved the epoch while the messages waited.
        epoch = 6;
        subject.early.opened("s1");

        expect(subject.sent).toEqual([message("u3")]);
        expect(subject.ended.map(({ error, turnId }) => [turnId, error])).toEqual([
            ["u1", CONTEXT_CHANGED],
            ["u2", CONTEXT_CHANGED],
        ]);
        expect(subject.finished).toEqual(["c1", "c2", "c3"]);
    });

    it("is handed over when its consent epoch has not moved", () => {
        const subject = rig({ contextAllowed: () => true, guidanceEpoch: () => 4 });

        subject.setStatus("s1", "starting");
        subject.early.submit({ ...message("u1"), context: "GUIDANCE" }, { ...call("c1"), guidanceEpoch: 4 });
        subject.early.opened("s1");

        expect(subject.sent).toEqual([{ context: "GUIDANCE", sessionId: "s1", text: "fix it", turnId: "u1" }]);
    });

    it("is handed over when the switch is on, and when nothing says otherwise", () => {
        for (const contextAllowed of [() => true, undefined]) {
            const subject = rig({ contextAllowed });

            subject.setStatus("s1", "starting");
            subject.early.submit({ ...message("u1"), context: "GUIDANCE" }, call("c1"));
            subject.early.opened("s1");

            expect(subject.sent).toEqual([{ context: "GUIDANCE", sessionId: "s1", text: "fix it", turnId: "u1" }]);
        }
    });
});

describe("a message for a session an earlier run of the app left behind", () => {
    it("fails at once with its own reason, not after the wait for a session nobody has heard of", () => {
        const subject = rig({ isLost: (sessionId) => sessionId === "s1" });

        expect(() => subject.early.submit(message(), call("c1"))).toThrow(LEFT_BEHIND);
        expect(subject.held).toEqual([]);
    });

    it("is held as before for a session that is merely unknown, since a send can arrive before its start", () => {
        const subject = rig({ isLost: () => false });

        expect(subject.early.submit(message(), call("c1"))).toBe(HELD);
    });

    it("never refuses a session this run has opened, whatever the list says", () => {
        const subject = rig({ isLost: () => true });

        subject.setStatus("s1", "idle");
        subject.early.submit(message(), call("c1"));
        expect(subject.sent).toHaveLength(1);
    });
});
