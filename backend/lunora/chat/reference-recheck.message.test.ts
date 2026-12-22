/**
 * The job-time recheck of a `msg:` reference (`referencesStillHeld`): it is read again from the job's own chat, returns the chat
 * file's stored key in the reference's place, leaves the vault check to the other references only, and holds the chat like any chat a
 * reference sits in: the same hold (refused after a lock or a revoked grant, and a claim against a lock) and the same renewal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { referencesStillHeld } from "./reference-recheck";

interface Call {
    args: Record<string, unknown>;
    kind: "gate" | "hold" | "keys" | "renew";
    shardKey: string;
}

const harness = vi.hoisted(() => {
    return {
        calls: [] as Call[],
        hold: { claimedAt: 7 as number | undefined, held: true },
        messageKeys: { keys: [] as string[], refused: false },
        renew: { held: true },
    };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (_reference: unknown, args: Record<string, unknown>, options: { shardKey: string }) => {
            if ("references" in args) {
                harness.calls.push({ args, kind: "keys", shardKey: options.shardKey });

                return harness.messageKeys;
            }

            if ("claimedAt" in args) {
                harness.calls.push({ args, kind: "renew", shardKey: options.shardKey });

                return harness.renew;
            }

            if ("requestId" in args) {
                harness.calls.push({ args, kind: "hold", shardKey: options.shardKey });

                return harness.hold;
            }

            harness.calls.push({ args, kind: "gate", shardKey: options.shardKey });

            return { chatIds: [], refused: false, storageKeys: (args.referenceIds as string[]).map((id) => `key-of-${id}`) };
        },
    };
});

vi.mock("../lib/thread-shard", () => {
    return { threadShardFor: async (_context: unknown, _userId: string, chatId: string) => `shard-of-${chatId}` };
});

const THREAD_ID = "k17a1b2c3d4e5f6g7h8j9k0m1n2p3q4r";

const recheck = async (referenceIds: string[], referenceImages: string[]) => {
    const claims: { claimedAt: number; shardKey: string; threadId: string }[] = [];
    const keys = await referencesStillHeld({} as never, {
        claims,
        referenceIds,
        referenceImages,
        requestedAt: 1,
        requestId: "r",
        threadId: THREAD_ID,
        userId: "u",
    });

    return { claims, keys };
};

const kinds = () => harness.calls.map((call) => call.kind);

beforeEach(() => {
    harness.calls = [];
    harness.hold = { claimedAt: 7, held: true };
    harness.messageKeys = { keys: ["agent-files/a"], refused: false };
    harness.renew = { held: true };
});

describe("referencesStillHeld with a message reference", () => {
    it("returns its stored key in its place among the others", async () => {
        const { keys } = await recheck(["file:x", "msg:abc:1"], ["https://u/x", "https://signed/y"]);

        expect(keys).toEqual(["key-of-file:x", "agent-files/a"]);
        expect(harness.calls[0]).toEqual({
            args: { references: [{ messageId: "abc", partIndex: 1 }], threadId: THREAD_ID },
            kind: "keys",
            shardKey: `shard-of-${THREAD_ID}`,
        });
        expect(harness.calls[1]?.args).toEqual({ referenceIds: ["file:x"], referenceImages: ["https://u/x"], userId: "u" });
    });

    it("asks the vault check nothing when every reference is a message's", async () => {
        const { keys } = await recheck(["msg:abc:0"], ["https://signed/y"]);

        expect(keys).toEqual(["agent-files/a"]);
        expect(kinds()).not.toContain("gate");
    });

    it("holds the chat the job runs in, once, with a claim taken on its owner's shard that the caller releases", async () => {
        const { claims } = await recheck(["msg:abc:0", "msg:abc:1"], ["https://signed/y", "https://signed/z"]);

        expect(kinds().filter((kind) => kind === "hold")).toHaveLength(1);
        expect(harness.calls.find((call) => call.kind === "hold")).toEqual({
            args: { requestedAt: 1, requestId: "r", threadId: THREAD_ID, userId: "u" },
            kind: "hold",
            shardKey: `shard-of-${THREAD_ID}`,
        });
        expect(claims).toEqual([{ claimedAt: 7, shardKey: `shard-of-${THREAD_ID}`, threadId: THREAD_ID }]);
    });

    it("renews that hold right before the provider call", async () => {
        await recheck(["msg:abc:0"], ["https://signed/y"]);

        expect(kinds().at(-1)).toBe("renew");
        expect(harness.calls.at(-1)?.args).toEqual({ claimedAt: 7, requestedAt: 1, requestId: "r", threadId: THREAD_ID, userId: "u" });
    });

    it("is no longer held when the chat was locked or the grant revoked after the request: the hold or its renewal refuses", async () => {
        harness.hold = { claimedAt: undefined, held: false };

        await expect(recheck(["msg:abc:0"], ["https://signed/y"])).resolves.toMatchObject({ keys: null });

        harness.hold = { claimedAt: 7, held: true };
        harness.renew = { held: false };

        await expect(recheck(["msg:abc:0"], ["https://signed/y"])).resolves.toMatchObject({ keys: null });
    });

    it("takes no hold when there is no message reference and the others sit in no chat", async () => {
        const { claims } = await recheck(["file:x"], ["https://u/x"]);

        expect(kinds()).toEqual(["gate"]);
        expect(claims).toEqual([]);
    });

    it("is no longer held when the message's image is refused, or the id is malformed", async () => {
        harness.messageKeys = { keys: [], refused: true };

        await expect(recheck(["msg:abc:0"], ["https://signed/y"])).resolves.toMatchObject({ keys: null });
        await expect(recheck(["msg:abc:-1"], ["https://signed/y"])).resolves.toMatchObject({ keys: null });
    });
});
