/** Stopping the chats one message was sent to: each by its own Stop, and none kept going by another that fails. */
import { describe, expect, it, vi } from "vitest";

import type { RunChat } from "./agent-run";
import { canStopRunChat, stopRun } from "./agent-run";

const working = (threadId: string): RunChat => {
    return { liveStreamId: `turn-${threadId}`, state: "working", threadId };
};

const stopsWith = (answers: Record<string, Error | { cancelled: boolean; delivered?: boolean; reason?: string }>) => {
    return {
        stop: vi.fn(async ({ threadId }: { start?: true; streamId?: string; threadId: string }) => {
            const answer = answers[threadId] ?? { cancelled: true, delivered: true };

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

describe(stopRun, () => {
    it("stops each chat that does something, by the turn it shows, and leaves the others alone", async () => {
        const stops = stopsWith({});
        const chats: RunChat[] = [
            working("a"),
            { state: "starting", threadId: "b" },
            { liveStreamId: "held", state: "starting", threadId: "c" },
            { state: "ready", threadId: "d" },
        ];

        await expect(outcomesOf(chats, stops)).resolves.toEqual(["a: stopped", "b: stopped", "c: stopped"]);
        expect(stops.stop.mock.calls.map(([input]) => input)).toEqual([
            { streamId: "turn-a", threadId: "a" },
            { start: true, threadId: "b" },
            { streamId: "held", threadId: "c" },
        ]);
        expect(stops.stopContinue).not.toHaveBeenCalled();
    });

    it("stops the others when one is refused, and tells each apart", async () => {
        const stops = stopsWith({
            a: new Error("offline"),
            b: { cancelled: true, delivered: false },
            c: { cancelled: false, reason: "other_turn" },
            d: { cancelled: false, reason: "no_turn" },
        });

        await expect(
            outcomesOf(
                ["a", "b", "c", "d", "e"].map((id) => working(id)),
                stops,
            ),
        ).resolves.toEqual(["a: failed", "b: not_reached", "c: went_on", "d: stopped", "e: stopped"]);
    });

    it("does not call an agent stopped that opened between the press and the stop", async () => {
        await expect(outcomesOf([{ state: "starting", threadId: "a" }], stopsWith({ a: { cancelled: false, reason: "no_turn" } }))).resolves.toEqual([
            "a: went_on",
        ]);
    });

    it("takes back the wish to go on at the reset, also of a chat where nothing runs", async () => {
        const stops = stopsWith({});

        await expect(outcomesOf([{ continuesLater: true, state: "ready", threadId: "a" }], stops)).resolves.toEqual(["a: stopped"]);
        expect(stops.stopContinue).toHaveBeenCalledExactlyOnceWith("a");
        expect(stops.stop).not.toHaveBeenCalled();
    });
});

it("offers a Stop only for a chat that does something or will", () => {
    expect(
        [
            working("a"),
            { state: "starting", threadId: "b" },
            { state: "ready", threadId: "c" },
            { continuesLater: true as const, state: "ready", threadId: "d" },
        ].map((chat) => canStopRunChat(chat)),
    ).toEqual([true, true, false, true]);
});
