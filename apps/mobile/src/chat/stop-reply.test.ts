import { describe, expect, it, vi } from "vitest";

import type { StopClient } from "./stop-reply";
import { stopReply } from "./stop-reply";
import { stopText } from "./stop-text";

const text = stopText("en");

const clientAnswering = (mutation: () => Promise<unknown>) => {
    const spy = vi.fn(mutation);

    return { client: { mutation: spy, subscribe: vi.fn() } as unknown as StopClient, spy };
};

const stop = async (client: StopClient, isHost: boolean) => {
    const reply = { isHost, streamId: "s1" };

    return await stopReply(client, { reply, text, threadId: "t1" });
};

describe(stopReply, () => {
    it("stops a cloud reply by its thread and a computer's turn by its stream, never queued", async () => {
        const cloud = clientAnswering(async () => {
            return { aborted: true };
        });
        const host = clientAnswering(async () => {
            return { cancelled: true, delivered: true };
        });

        await expect(stop(cloud.client, false)).resolves.toBeUndefined();
        await expect(stop(host.client, true)).resolves.toBeUndefined();

        expect(cloud.spy).toHaveBeenCalledWith(expect.anything(), { threadId: "t1" }, { onlineOnly: true });
        expect(host.spy).toHaveBeenCalledWith(expect.anything(), { streamId: "s1", threadId: "t1" }, { onlineOnly: true });
    });

    it.each([
        ["the computer was not reached", { cancelled: true, delivered: false }, text.hostNotReached],
        ["a newer turn is live", { cancelled: false, reason: "other_turn" }, text.otherTurn],
        ["the turn had ended", { cancelled: false, reason: "no_turn" }, undefined],
    ])("says what a computer's stop answered when %s", async (_case, answer, expected) => {
        await expect(stop(clientAnswering(async () => answer).client, true)).resolves.toBe(expected);
    });

    it.each([
        ["the owner's reply", { code: "CONFLICT", data: { code: "OWNER_RUN" } }, false, text.ownerRun],
        ["a locked chat", { code: "FORBIDDEN", data: { code: "THREAD_LOCKED" } }, false, text.refused],
        ["another person's computer", { code: "NOT_FOUND" }, true, text.hostRefused],
        ["a lost connection", new Error("timeout"), false, text.failed],
    ])("words the refusal of %s", async (_case, failure, isHost, expected) => {
        const { client } = clientAnswering(async () => {
            throw failure;
        });

        await expect(stop(client, isHost)).resolves.toBe(expected);
    });
});
