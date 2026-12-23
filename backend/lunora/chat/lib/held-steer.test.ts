import { describe, expect, it } from "vitest";

import {
    ACK_FRESH_MS,
    ackHeldSteers,
    heldSteerId,
    holdSteer,
    lapseHeldSteers,
    markSteerWithdrawn,
    MAX_HELD_PER_RUN,
    MAX_TEAMMATE_STEER_CHARS,
    MAX_TEAMMATE_STEER_LINES,
    MAX_TEAMMATE_STEERS_PER_RUN,
    normalizeTeammateSteer,
    resolveHeldSteer,
    steersOfSender,
    steerWindowMs,
} from "./held-steer";
import { MAX_QUEUED_STEERS, MAX_STEERS_PER_RUN, queueSteer, type SteerEntry, takeQueuedSteers, withdrawQueuedSteer, withoutQueuedText } from "./steer-queue";

const hold = (entries: SteerEntry[], authorId: string, clientId: string): SteerEntry[] | undefined =>
    holdSteer(entries, { authorId, id: heldSteerId(authorId, clientId), sentAt: 1, text: `from ${authorId}`, windowMs: 8000 });

const one = (): SteerEntry[] => hold([], "writer", "a")!;

const ID = heldSteerId("writer", "a");

describe("holding", () => {
    it("is held, never queued, so no take reaches it", () => {
        expect(one()).toStrictEqual([{ authorId: "writer", id: "writer:a", sentAt: 1, status: "held", text: "from writer", windowMs: 8000 }]);
        expect(takeQueuedSteers(one())).toBeUndefined();
    });

    it("keeps one waiting message a sender, a few a reply, and a bounded number over the reply", () => {
        expect(hold(one(), "writer", "b")).toBeUndefined();

        let entries: SteerEntry[] = [];

        for (let index = 0; index < MAX_HELD_PER_RUN; index += 1) {
            entries = hold(entries, `writer-${String(index)}`, "a")!;
        }

        expect(hold(entries, "writer-x", "a")).toBeUndefined();

        entries = [];

        for (let index = 0; index < MAX_TEAMMATE_STEERS_PER_RUN; index += 1) {
            const held = hold(entries, "writer", String(index))!;

            entries = resolveHeldSteer(held, heldSteerId("writer", String(index)), "veto", 2).entries;
        }

        expect(hold(entries, "writer", "one-more")).toBeUndefined();
        expect(markSteerWithdrawn(entries, { authorId: "writer", id: "writer:late" })).toBeUndefined();
    });

    it("does not count a teammate's markers against the run user's cap over the reply", () => {
        const markers: SteerEntry[] = Array.from({ length: MAX_TEAMMATE_STEERS_PER_RUN }, (_, index) => {
            return { authorId: "writer", id: `writer:${String(index)}`, status: "vetoed" };
        });
        const own: SteerEntry[] = Array.from({ length: MAX_STEERS_PER_RUN - 1 }, (_, index) => {
            return { id: `own-${String(index)}`, status: "delivered" };
        });

        expect(queueSteer([...markers, ...own], { id: "last", sentAt: 1, text: "mine" })).toBeDefined();
        expect(withdrawQueuedSteer([...markers, ...own], "not-yet-there", { live: true }).changed).toBe(true);
    });

    it("does not use up the run user's own caps, nor can it be withdrawn as one of theirs", () => {
        let entries = one();

        for (let index = 0; index < MAX_QUEUED_STEERS; index += 1) {
            entries = queueSteer(entries, { id: `own-${String(index)}`, sentAt: 1, text: "mine" })!;
        }

        expect(entries.filter((entry) => entry.status === "queued")).toHaveLength(MAX_QUEUED_STEERS);

        const withdrawn = withdrawQueuedSteer(entries, ID, { live: false });

        expect(withdrawn.outcome).toBe("unknown");
        expect(withdrawn.entries.find((entry) => entry.id === ID)?.status).toBe("held");
    });
});

describe("the owner's viewing", () => {
    it("starts at the first confirmation and keeps its start while they stay fresh", () => {
        const first = ackHeldSteers(one(), [ID], 100);

        expect(first.open).toStrictEqual([{ id: ID, seenAt: 100, windowMs: 8000 }]);

        const second = ackHeldSteers(first.entries, [ID], 100 + ACK_FRESH_MS);

        expect(second.open[0]?.seenAt).toBe(100);
        expect(second.entries[0]?.ackedAt).toBe(100 + ACK_FRESH_MS);
    });

    it("starts again after a gap", () => {
        const first = ackHeldSteers(one(), [ID], 100);
        const later = 100 + ACK_FRESH_MS + 1;

        expect(ackHeldSteers(first.entries, [ID], later).open[0]?.seenAt).toBe(later);
    });

    it("touches only the held entries it names", () => {
        expect(ackHeldSteers(one(), ["writer:other"], 100)).toMatchObject({ changed: false, open: [] });

        const vetoed = resolveHeldSteer(one(), ID, "veto", 2).entries;

        expect(ackHeldSteers(vetoed, [ID], 100).changed).toBe(false);
    });
});

describe("leaving held", () => {
    it.each([
        ["veto", "vetoed"],
        ["withdraw", "withdrawn"],
    ] as const)("on %s drops the text, keeps the marker and answers the next call with what happened", (action, status) => {
        const result = resolveHeldSteer(one(), ID, action, 2);

        expect(result).toMatchObject({ changed: true, outcome: status });
        expect(result.entries).toStrictEqual([{ authorId: "writer", id: ID, status }]);
        expect(resolveHeldSteer(result.entries, ID, "accept", 3).outcome).toBe(status);
        expect(resolveHeldSteer(result.entries, ID, "veto", 3).outcome).toBe(status);
    });

    it("lets a veto win over an earlier accept that nothing has taken yet", () => {
        const accepted = resolveHeldSteer(one(), ID, "accept", 5);

        expect(accepted.entries[0]).toMatchObject({ acceptedAt: 5, seenAt: 5, status: "held" });
        expect(resolveHeldSteer(accepted.entries, ID, "accept", 6)).toMatchObject({ changed: false, outcome: "accepted" });
        expect(resolveHeldSteer(accepted.entries, ID, "veto", 6).outcome).toBe("vetoed");
    });

    it("answers unknown for an id that is not a teammate's entry", () => {
        const own = queueSteer([], { id: "own", sentAt: 1, text: "mine" })!;

        expect(resolveHeldSteer(own, "own", "veto", 2).outcome).toBe("unknown");
    });

    it("lapses with its text when the reply ends, beside the run user's own queued steer", () => {
        const entries = queueSteer(one(), { id: "own", sentAt: 1, text: "mine" })!;

        expect(withoutQueuedText(entries)).toStrictEqual([
            { authorId: "writer", id: ID, status: "lapsed" },
            { id: "own", status: "queued" },
        ]);
        expect(lapseHeldSteers(entries)?.map((entry) => entry.status)).toStrictEqual(["lapsed", "queued"]);
        expect(lapseHeldSteers([])).toBeUndefined();
    });

    it("tells a sender about their own entries only, by the id they chose and without text", () => {
        const entries = hold(one(), "other", "a")!;

        expect(steersOfSender(entries, "writer", 0)).toStrictEqual([{ status: "held", steerId: "a", windowMs: 8000 }]);
    });
});

describe("the text", () => {
    it("loses hidden characters and the runs that could push part of it out of view", () => {
        expect(normalizeTeammateSteer("  look\u{E0041}\u{202E}   here \r\n\n\n\nand    there ")).toStrictEqual({ text: "look here\n\nand there" });
    });

    it("is refused when empty or more than the owner can be shown", () => {
        expect(normalizeTeammateSteer("\u{200B} \n")).toStrictEqual({ problem: "empty" });
        expect(normalizeTeammateSteer("x".repeat(MAX_TEAMMATE_STEER_CHARS + 1))).toStrictEqual({ problem: "too_long" });
        expect(normalizeTeammateSteer(`${"x\n".repeat(MAX_TEAMMATE_STEER_LINES)}x`)).toStrictEqual({ problem: "too_long" });
    });
});

describe("the owner's window", () => {
    it.each([
        [undefined, 8000],
        [0, 0],
        [60, 60_000],
        [61, 0],
        [-1, 0],
        [1.5, 0],
        ["8", 0],
    ])("reads %s as %s ms", (stored, windowMs) => {
        expect(steerWindowMs(stored)).toBe(windowMs);
    });
});

describe("the time a sender is told is left", () => {
    const held = { authorId: "writer", id: "writer:a", status: "held" as const, text: "hi", windowMs: 8000 };
    const left = (entry: Record<string, unknown>, now: number) => steersOfSender([{ ...held, ...entry }], "writer", now)[0]?.remainingMs;

    it("says how long the viewing stays true without another confirmation", () => {
        const [state] = steersOfSender([{ ...held, ackedAt: 3000, seenAt: 1000 }], "writer", 4000);

        expect(state).toMatchObject({ confirmedAt: 3000, freshForMs: ACK_FRESH_MS - 1000, remainingMs: 5000 });
    });

    it("counts down the owner's current viewing and stops at zero", () => {
        expect(left({ ackedAt: 1000, seenAt: 1000 }, 4000)).toBe(5000);
        expect(left({ ackedAt: 9000, seenAt: 1000 }, 12_000)).toBe(0);
    });

    it("is unknown before the owner looked, after they stopped, and without a timer", () => {
        expect(left({}, 4000)).toBeUndefined();
        expect(left({ ackedAt: 1000, seenAt: 1000 }, 1000 + ACK_FRESH_MS + 1)).toBeUndefined();
        expect(left({ ackedAt: 1000, seenAt: 1000, windowMs: 0 }, 2000)).toBeUndefined();
    });
});
