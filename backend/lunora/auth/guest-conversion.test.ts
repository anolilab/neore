import { describe, expect, it, vi } from "vitest";

import { destinationRetryIdentifier, destinationRetryPrefix, guestRetryIdentifier } from "../lib/guest-merge-hand-over";
import { retryHandOver } from "./guest-conversion";

type Row = { expiresAt: Date; value: string };

const pendingGuest = (guestId: string, destinationId = "user-1"): [string, Row][] => [
    [destinationRetryIdentifier(destinationId, guestId), { expiresAt: new Date(Date.now() + 60_000), value: JSON.stringify({ guestId }) }],
    [guestRetryIdentifier(guestId), { expiresAt: new Date(Date.now() + 60_000), value: JSON.stringify({ destinationId }) }],
];

const setup = (guestIsAnonymous: boolean | null = true, entries: [string, Row][] = pendingGuest("guest-1")) => {
    const rows = new Map<string, Row>(entries);
    const adapter = {
        deleteUserSessions: vi.fn(async () => {}),
        deleteVerificationByIdentifier: vi.fn(async (identifier: string) => {
            rows.delete(identifier);
        }),
        findUserById: vi.fn(async () => (guestIsAnonymous === null ? null : { isAnonymous: guestIsAnonymous })),
    };
    const raw = {
        // The `gte` and `lt` clauses of the identifier range, as the adapter compares them.
        findMany: vi.fn(async ({ where }: { where: { operator: string; value: string }[] }) => {
            const matches: Record<string, unknown>[] = [];

            for (const [identifier, row] of rows) {
                if (where.every((clause) => (clause.operator === "gte" ? identifier >= clause.value : identifier < clause.value))) {
                    matches.push({ ...row, identifier });
                }
            }

            return matches;
        }),
    };
    const ctx = { context: { adapter: raw, internalAdapter: adapter, newSession: { user: { id: "user-1" } } } } as never;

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

    it("hands over every pending guest, and one failure keeps only its own records", async () => {
        const { ctx, rows } = setup(true, [...pendingGuest("guest-1"), ...pendingGuest("guest-2"), ...pendingGuest("guest-3", "user-2")]);
        const handOver = vi.fn(async (guestId: string) => {
            if (guestId === "guest-1") {
                throw new Error("queue down");
            }
        });

        await retryHandOver(ctx, handOver);

        expect(handOver.mock.calls.map(([guestId]) => guestId)).toStrictEqual(["guest-1", "guest-2"]);
        expect([...rows.keys()].toSorted((a, b) => a.localeCompare(b))).toStrictEqual(
            [
                destinationRetryIdentifier("user-1", "guest-1"),
                guestRetryIdentifier("guest-1"),
                destinationRetryIdentifier("user-2", "guest-3"),
                guestRetryIdentifier("guest-3"),
            ].toSorted((a, b) => a.localeCompare(b)),
        );
    });

    it("drops an expired destination record without a hand-over", async () => {
        const expired: [string, Row] = [
            destinationRetryIdentifier("user-1", "guest-1"),
            { expiresAt: new Date(Date.now() - 1000), value: JSON.stringify({ guestId: "guest-1" }) },
        ];
        const { ctx, rows } = setup(true, [expired]);
        const handOver = vi.fn(async () => {});

        await retryHandOver(ctx, handOver);

        expect(handOver).not.toHaveBeenCalled();
        expect(rows.size).toBe(0);
    });

    it("drops a malformed entry and still hands the others over", async () => {
        const bad: [string, Row] = [`${destinationRetryPrefix("user-1")}broken`, { expiresAt: new Date(Date.now() + 60_000), value: "not json" }];
        const { ctx, rows } = setup(true, [bad, ...pendingGuest("guest-2")]);
        const handOver = vi.fn(async () => {});

        await retryHandOver(ctx, handOver);

        expect(handOver).toHaveBeenCalledExactlyOnceWith("guest-2", "user-1");
        expect(rows.size).toBe(0);
    });
});
