import { describe, expect, it, vi } from "vitest";

import { destinationRetryIdentifier, guestRetryIdentifier } from "../lib/guest-merge-hand-over";
import { retryHandOver } from "./guest-conversion";

const setup = (guestIsAnonymous: boolean | null = true) => {
    const rows = new Map<string, { expiresAt: Date; value: string }>([
        [destinationRetryIdentifier("user-1"), { expiresAt: new Date(Date.now() + 60_000), value: JSON.stringify({ guestId: "guest-1" }) }],
        [guestRetryIdentifier("guest-1"), { expiresAt: new Date(Date.now() + 60_000), value: JSON.stringify({ destinationId: "user-1" }) }],
    ]);
    const adapter = {
        deleteUserSessions: vi.fn(async () => {}),
        deleteVerificationByIdentifier: vi.fn(async (identifier: string) => {
            rows.delete(identifier);
        }),
        findUserById: vi.fn(async () => (guestIsAnonymous === null ? null : { isAnonymous: guestIsAnonymous })),
        findVerificationValue: vi.fn(async (identifier: string) => rows.get(identifier) ?? null),
    };
    const ctx = { context: { internalAdapter: adapter, newSession: { user: { id: "user-1" } } } } as never;

    return { adapter, ctx, rows };
};

describe("retryHandOver", () => {
    it("hands the guest over at the destination's next sign-in, and clears both records", async () => {
        const { ctx, rows } = setup();
        const handOver = vi.fn(async () => {});

        await retryHandOver(ctx, handOver);

        expect(handOver).toHaveBeenCalledExactlyOnceWith("guest-1", "user-1");
        expect(rows.size).toBe(0);
    });

    it("keeps both records when the hand-over fails again", async () => {
        const { ctx, rows } = setup();

        await retryHandOver(ctx, async () => {
            throw new Error("queue down");
        });

        expect(rows.size).toBe(2);
    });

    it("drops the records without a hand-over when the guest is gone", async () => {
        const { ctx, rows } = setup(null);
        const handOver = vi.fn(async () => {});

        await retryHandOver(ctx, handOver);

        expect(handOver).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
    });
});
