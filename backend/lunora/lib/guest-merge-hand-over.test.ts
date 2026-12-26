import { describe, expect, it, vi } from "vitest";

import {
    clearRetryRecord,
    HAND_OVER_RECORD_TRIES,
    RETRY_RECORD_TTL_MS,
    destinationRetryIdentifier,
    guestRetryIdentifier,
    handOverGuestMerge,
    UnrecoverableHandOverError,
    withRetryRecord,
} from "./guest-merge-hand-over";

describe("handOverGuestMerge", () => {
    it("writes the record, then queues the job", async () => {
        const order: string[] = [];

        await handOverGuestMerge(
            async () => {
                order.push("record");
            },
            async () => {
                order.push("queue");
            },
        );

        expect(order).toStrictEqual(["record", "queue"]);
    });

    it("tries the record again once, and goes on when that try works", async () => {
        const record = vi.fn().mockRejectedValueOnce(new Error("shard unavailable")).mockResolvedValueOnce(null);
        const queue = vi.fn(async () => {});

        await handOverGuestMerge(record, queue);

        expect(record).toHaveBeenCalledTimes(2);
        expect(queue).toHaveBeenCalledOnce();
    });

    it("still queues the job when the record cannot be written, then fails the hand-over so its caller keeps it", async () => {
        const failure = new Error("shard unavailable");
        const record = vi.fn(async () => {
            throw failure;
        });
        const queue = vi.fn(async () => {});

        await expect(handOverGuestMerge(record, queue)).rejects.toBe(failure);
        expect(record).toHaveBeenCalledTimes(HAND_OVER_RECORD_TRIES);
        expect(queue).toHaveBeenCalledOnce();
    });

    it("fails when the job cannot be queued, whatever the record did", async () => {
        await expect(
            handOverGuestMerge(
                async () => {},
                async () => {
                    throw new Error("queue unavailable");
                },
            ),
        ).rejects.toThrow("queue unavailable");
    });

    it("writes the guest's marker before queueing when the record cannot be written, and still fails the hand-over", async () => {
        const failure = new Error("shard unavailable");
        const order: string[] = [];

        await expect(
            handOverGuestMerge(
                async () => {
                    throw failure;
                },
                async () => {
                    order.push("queue");
                },
                async () => {
                    order.push("mark");
                },
            ),
        ).rejects.toBe(failure);
        expect(order).toStrictEqual(["mark", "queue"]);
    });

    it("throws before queueing when neither the record nor the marker can be written", async () => {
        const queue = vi.fn(async () => {});
        const markFailure = new Error("marker unavailable");

        await expect(
            handOverGuestMerge(
                async () => {
                    throw new Error("shard unavailable");
                },
                queue,
                async () => {
                    throw markFailure;
                },
            ),
        ).rejects.toBe(markFailure);
        expect(queue).not.toHaveBeenCalled();
    });

    it("does not write the marker when the record is written", async () => {
        const mark = vi.fn(async () => {});

        await handOverGuestMerge(
            async () => {},
            async () => {},
            mark,
        );

        expect(mark).not.toHaveBeenCalled();
    });
});

describe("withRetryRecord", () => {
    const fakeStore = () => {
        const rows = new Map<string, string>();

        return {
            rows,
            store: {
                create: vi.fn(async (row: { expiresAt: Date; identifier: string; value: string }) => {
                    rows.set(row.identifier, row.value);
                }),
                remove: vi.fn(async (identifier: string) => {
                    rows.delete(identifier);
                }),
            },
        };
    };
    const log = { error: vi.fn() };

    it("keeps both retry records and queues nothing when neither the record nor the marker can be written", async () => {
        const { rows, store } = fakeStore();
        const queue = vi.fn(async () => {});
        const markFailure = new Error("marker unavailable");

        await expect(
            withRetryRecord(
                store,
                "guest-1",
                "user-1",
                log,
                async () =>
                    await handOverGuestMerge(
                        async () => {
                            throw new Error("shard unavailable");
                        },
                        queue,
                        async () => {
                            throw markFailure;
                        },
                    ),
                () => 1000,
            ),
        ).rejects.toBe(markFailure);
        expect(queue).not.toHaveBeenCalled();
        expect([...rows.keys()].toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            destinationRetryIdentifier("user-1", "guest-1"),
            guestRetryIdentifier("guest-1"),
        ]);
        expect(JSON.parse(rows.get(guestRetryIdentifier("guest-1"))!)).toStrictEqual({ destinationId: "user-1" });
        expect(store.create.mock.calls[0]![0].expiresAt.getTime()).toBe(1000 + RETRY_RECORD_TTL_MS);
    });

    it("clears both records when the hand-over succeeds", async () => {
        const { rows, store } = fakeStore();

        await withRetryRecord(
            store,
            "guest-1",
            "user-1",
            log,
            async () =>
                await handOverGuestMerge(
                    async () => {},
                    async () => {},
                ),
        );

        expect(rows.size).toBe(0);
    });

    it("still attempts the hand-over when the records cannot be written, and logs it", async () => {
        const { store } = fakeStore();
        const failing = {
            ...store,
            create: vi.fn(async () => {
                throw new Error("verification store down");
            }),
        };
        const handOver = vi.fn(async () => {});
        const logger = { error: vi.fn() };

        await withRetryRecord(failing, "guest-1", "user-1", logger, handOver);

        expect(handOver).toHaveBeenCalledOnce();
        expect(logger.error).toHaveBeenCalledOnce();
    });

    it("throws UnrecoverableHandOverError when the records cannot be written and the hand-over fails", async () => {
        const { store } = fakeStore();
        const failing = {
            ...store,
            create: vi.fn(async () => {
                throw new Error("verification store down");
            }),
        };
        const handOverFailure = new Error("queue down");
        const logger = { error: vi.fn() };

        const rejection = withRetryRecord(failing, "guest-1", "user-1", logger, async () => {
            throw handOverFailure;
        });

        await expect(rejection).rejects.toBeInstanceOf(UnrecoverableHandOverError);
        await expect(rejection).rejects.toHaveProperty("cause", handOverFailure);
        expect(logger.error).toHaveBeenCalledOnce();
    });

    it("rethrows the hand-over's own error and keeps the records when they were written", async () => {
        const { rows, store } = fakeStore();
        const handOverFailure = new Error("queue down");

        await expect(
            withRetryRecord(store, "guest-1", "user-1", log, async () => {
                throw handOverFailure;
            }),
        ).rejects.toBe(handOverFailure);
        expect(rows.size).toBe(2);
    });

    it("keeps the first guest's records when a second guest converts into the same destination and succeeds", async () => {
        const { rows, store } = fakeStore();

        await expect(
            withRetryRecord(store, "guest-1", "user-1", log, async () => {
                throw new Error("queue down");
            }),
        ).rejects.toThrow("queue down");
        await withRetryRecord(store, "guest-2", "user-1", log, async () => {});

        expect([...rows.keys()].toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            destinationRetryIdentifier("user-1", "guest-1"),
            guestRetryIdentifier("guest-1"),
        ]);
    });

    it("keeps both guests' records when both fail, and clearing one leaves the other", async () => {
        const { rows, store } = fakeStore();
        const fail = async () => {
            throw new Error("queue down");
        };

        await expect(withRetryRecord(store, "guest-1", "user-1", log, fail)).rejects.toThrow("queue down");
        await expect(withRetryRecord(store, "guest-2", "user-1", log, fail)).rejects.toThrow("queue down");
        expect(rows.size).toBe(4);

        await clearRetryRecord(store, "guest-1", "user-1", log);

        expect([...rows.keys()].toSorted((a, b) => a.localeCompare(b))).toStrictEqual([
            destinationRetryIdentifier("user-1", "guest-2"),
            guestRetryIdentifier("guest-2"),
        ]);
    });
});
