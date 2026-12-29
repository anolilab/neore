/** Stopping the chats one message was sent to: each by its own Stop, and none kept going by another that fails. */
import { describe, expect, it, vi } from "vitest";

import type { RunChat } from "./agent-run";
import { canStopRunChat, stopRun } from "./agent-run";

interface Answer {
    cancelled: boolean;
    delivered?: boolean;
    reason?: string;
    unreachable?: true;
}

const working = (threadId: string): RunChat => {
    return { liveStreamId: `turn-${threadId}`, threadId };
};

/** `after`: the run as it is once the stops were answered. */
const stopsWith = (answers: Record<string, Answer | Error>, after?: RunChat[]) => {
    return {
        hold: vi.fn(),
        read: vi.fn(async () => {
            if (after === undefined) {
                throw new Error("offline");
            }

            return after;
        }),
        stop: vi.fn(async ({ start, threadId }: { start?: true; streamId?: string; threadId: string }) => {
            const answer = answers[start === true ? `${threadId} start` : threadId] ?? { cancelled: true, delivered: true };

            if (answer instanceof Error) {
                throw answer;
            }

            return answer;
        }),
        stopContinue: vi.fn(async () => null),
    };
};

const outcomesOf = async (chats: RunChat[], stops: ReturnType<typeof stopsWith>): Promise<string[]> => {
    const outcomes = await stopRun(chats, stops);

    return outcomes.map(({ chat, outcome }) => `${chat.threadId}: ${outcome}`);
};

const NO_TURN = { cancelled: false, reason: "no_turn" };

describe(stopRun, () => {
    it("stops each chat that does something, by the turn it shows, and leaves the others alone", async () => {
        const stops = stopsWith({});

        await expect(outcomesOf([working("a"), { isOpening: true, threadId: "b" }, { threadId: "c" }], stops)).resolves.toEqual(["a: stopped", "b: stopped"]);
        expect(stops.stop.mock.calls.map(([input]) => input)).toEqual([
            { streamId: "turn-a", threadId: "a" },
            { start: true, threadId: "b" },
        ]);
        expect(stops.stopContinue).not.toHaveBeenCalled();
        expect(stops.read).not.toHaveBeenCalled();
    });

    it("stops the start too when the first message still waits for the agent, the message first", async () => {
        const stops = stopsWith({});

        await expect(outcomesOf([{ ...working("a"), isOpening: true }], stops)).resolves.toEqual(["a: stopped"]);
        expect(stops.stop.mock.calls.map(([input]) => input)).toEqual([
            { streamId: "turn-a", threadId: "a" },
            { start: true, threadId: "a" },
        ]);
    });

    it("holds what waits in every chat before it stops one, also in a chat where nothing runs", async () => {
        const stops = stopsWith({});

        await stopRun([working("a"), { threadId: "b" }], stops);

        expect(stops.hold.mock.calls).toEqual([["a"], ["b"]]);
        expect(stops.hold.mock.invocationCallOrder[1]).toBeLessThan(stops.stop.mock.invocationCallOrder[0] ?? 0);
    });

    it("stops the others when one is refused, and tells each apart", async () => {
        const stops = stopsWith({
            a: new Error("offline"),
            b: { cancelled: true, delivered: false },
            c: { cancelled: true, delivered: true, unreachable: true },
        });

        await expect(
            outcomesOf(
                ["a", "b", "c", "d"].map((id) => working(id)),
                stops,
            ),
        ).resolves.toEqual(["a: failed", "b: not_reached", "c: unreachable", "d: stopped"]);
    });

    it("judges a chat with nothing left to stop by what it does now, not by the answer", async () => {
        const opening = { isOpening: true as const, threadId: "opened" };
        const chats = [opening, { ...opening, threadId: "took a message" }, working("ended"), working("newer turn"), working("lagging read")];
        const stops = stopsWith(
            {
                ended: NO_TURN,
                "lagging read": NO_TURN,
                "newer turn": { cancelled: false, reason: "other_turn" },
                "opened start": NO_TURN,
                "took a message start": NO_TURN,
            },
            [
                { threadId: "opened" },
                working("took a message"),
                { threadId: "ended" },
                { liveStreamId: "another", threadId: "newer turn" },
                working("lagging read"),
            ],
        );

        await expect(outcomesOf(chats, stops)).resolves.toEqual([
            "opened: stopped",
            "took a message: went_on",
            "ended: stopped",
            "newer turn: went_on",
            "lagging read: stopped",
        ]);
        expect(stops.read).toHaveBeenCalledOnce();
    });

    it("does not call a chat stopped when what it does now cannot be read", async () => {
        await expect(outcomesOf([{ isOpening: true, threadId: "a" }], stopsWith({ "a start": NO_TURN }))).resolves.toEqual(["a: failed"]);
    });

    it("takes back the wish to go on at the reset, also of a chat where nothing runs", async () => {
        const stops = stopsWith({});

        await expect(outcomesOf([{ continuesLater: true, threadId: "a" }], stops)).resolves.toEqual(["a: stopped"]);
        expect(stops.stopContinue).toHaveBeenCalledExactlyOnceWith("a");
        expect(stops.stop).not.toHaveBeenCalled();
    });
});

it("offers a Stop only for a chat that does something or will", () => {
    expect(
        [working("a"), { isOpening: true as const, threadId: "b" }, { threadId: "c" }, { continuesLater: true as const, threadId: "d" }].map((chat) =>
            canStopRunChat(chat),
        ),
    ).toEqual([true, true, false, true]);
});
