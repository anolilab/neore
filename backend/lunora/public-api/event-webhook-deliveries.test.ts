/**
 * The Events webhook delivery queue against the real schema: the sweep queues matching events and gaps, the claim returns the
 * watermark, a failed attempt is retried a bounded number of times, a refused one is not retried, a removed host ends its
 * subscription, an expired subscription sends nothing, and ending a subscription orphans what was queued, which the sweep drains.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";
import schema from "../schema";
import { subscribeOn, type SubscribeWrite, unsubscribeOn } from "./event-webhooks";
import {
    BACKOFF_MS,
    claimOn,
    dispatchOn,
    DRAIN_BATCH,
    LEASE_MS,
    MAX_ATTEMPTS,
    RETRY_WINDOW_MS,
    recordAttemptOn,
    SCAN_BATCH,
    SETTLED_RETENTION_MS,
    watermarkFor,
} from "./event-webhook-deliveries";
import { pruneMcpEvents } from "./events";
import { MAX_SUBSCRIPTIONS } from "./events-webhook";

const OWNER = "owner-user";
const HOST = "hooks.example.com";
const CALLBACK_URL = `https://${HOST}/neore`;
const NOW = 1_000_000_000;
const MESSAGE_ID = /^msg_[\da-f]{32}$/;
const TTL = 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

const approve = async () => await harness.run(async (ctx: any) => await ctx.db.insert("eventWebhookHosts", { createdAt: NOW, host: HOST, userId: OWNER }));

interface SeedEvent {
    name?: string;
    seq: number;
    threadId?: string;
    timestamp?: number;
}

const seed = async (events: SeedEvent[]) =>
    await harness.run(async (ctx: any) => {
        for (const event of events) {
            await ctx.db.insert("mcpEvents", {
                createdAt: NOW,
                data: JSON.stringify(event.threadId === undefined ? {} : { threadId: event.threadId }),
                eventId: `evt-${event.seq}`,
                name: event.name ?? "run.completed",
                seq: event.seq,
                timestamp: event.timestamp ?? NOW,
                userId: OWNER,
            });
        }
    });

/** Deletes log rows directly: what a chat's deletion does, which is no retention and leaves no gap. */
const prune = async (seqs: number[]) =>
    await harness.run(async (ctx: any) => {
        for (const seq of seqs) {
            const row = await ctx.db.mcpEvents.findFirst({ where: { seq, userId: OWNER } });

            await ctx.db.delete("mcpEvents", row._id);
        }
    });

/** Deletes log rows as the retention sweep does: the watermark's `prunedThrough` moves to the highest seq removed. */
const retain = async (seqs: number[]) => {
    await prune(seqs);
    await harness.run(async (ctx: any) => {
        const seq = Math.max(...seqs);
        const watermark = await ctx.db.mcpEventWatermarks.findFirst({ where: { userId: OWNER } });

        if (watermark) {
            await ctx.db.patch("mcpEventWatermarks", watermark._id, { prunedThrough: seq, seq: Math.max(seq, watermark.seq) });
        } else {
            await ctx.db.insert("mcpEventWatermarks", { prunedThrough: seq, seq, userId: OWNER });
        }
    });
};

const lifetimeOf = async (): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const row = await ctx.db.eventWebhookSubscriptions.findFirst({ where: { userId: OWNER } });

        return row.subscriptionLifetime;
    });

const censusDueAt = async (): Promise<number | undefined> =>
    await harness.run(async (ctx: any) => {
        const census = await ctx.db.shardActivity.findFirst({ where: { shardKey: OWNER } });

        return census?.nextDueAt;
    });

const prunedThroughNow = async (): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const watermark = await ctx.db.mcpEventWatermarks.findFirst({ where: { userId: OWNER } });

        return watermark.prunedThrough ?? 0;
    });

const subscriptionCount = async (): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.eventWebhookSubscriptions.findMany({ where: { userId: OWNER } });

        return page.length;
    });

const deliveryCount = async (): Promise<number> => {
    const rows = await deliveries();

    return rows.length;
};

const orphanRow = (seq: number, status: string, updatedAt = NOW) => {
    return {
        attempts: 0,
        createdAt: NOW,
        eventId: `evt-${seq}`,
        firstAttemptAt: 0,
        keyHash: "hash-1",
        kind: "event",
        lastError: "",
        leaseUntil: 0,
        name: "run.completed",
        nextAttemptAt: NOW,
        seq,
        status,
        subscriptionLifetime: "gone",
        timestamp: NOW,
        updatedAt,
        userId: OWNER,
        webhookId: "msg_test",
    };
};

const writeOf = (overrides: Partial<SubscribeWrite> = {}): SubscribeWrite => {
    return {
        argumentsKey: "{}",
        cursorSeq: null,
        grantedTtlMs: TTL,
        host: HOST,
        id: "sub_1",
        keyHash: "hash-1",
        maxAgeMs: null,
        name: "run.completed",
        principal: "key-1",
        recordVerification: false,
        secretCiphertext: "ciphertext-1",
        url: CALLBACK_URL,
        userId: OWNER,
        ...overrides,
    };
};

const subscribe = async (input: SubscribeWrite, now = NOW) => await harness.run(async (ctx: any) => await subscribeOn(ctx, input, now));

const deliveries = async () =>
    await harness.run(async (ctx: any) => {
        const { page } = await ctx.db.eventWebhookDeliveries.findMany({ where: { userId: OWNER } });

        return page;
    });

const deliveryAt = async (seq: number) => {
    const rows = await deliveries();

    return rows.find((row: { seq: number }) => row.seq === seq);
};

const seqsOf = async (): Promise<number[]> => {
    const rows = await deliveries();

    return rows.map((row: { seq: number }) => row.seq).toSorted((a: number, b: number) => a - b);
};

const idAt = async (seq: number): Promise<Id<"eventWebhookDeliveries">> => {
    const row = await deliveryAt(seq);

    return row._id;
};

const effects = () => {
    return {
        deliver: vi.fn(async (_deliveryId: unknown, _userId: unknown) => undefined),
        terminate: vi.fn(async (_input: unknown) => undefined),
    };
};

const sweep = async (now: number, effect = effects()) => {
    return {
        effect,
        outcome: await harness.run(async (ctx: any) => await dispatchOn(ctx, now, effect as never)),
    };
};

const claim = async (id: Id<"eventWebhookDeliveries">, now: number) => await harness.run(async (ctx: any) => await claimOn(ctx, id, now));

/** Records the outcome of the attempt the row is on (its current `attempts`), as the sender does for the attempt it claimed. */
const record = async (id: Id<"eventWebhookDeliveries">, outcome: { category: string; kind: string }, now: number) =>
    await harness.run(async (ctx: any) => {
        const row = await ctx.db.get("eventWebhookDeliveries", id);

        await recordAttemptOn(ctx, id, row.attempts, outcome, now);
    });

describe("the sweep", () => {
    it("queues a delivery for each matching event and no other", async () => {
        await approve();
        await seed([{ seq: 1 }, { name: "run.failed", seq: 2 }, { seq: 3 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));

        const { effect, outcome } = await sweep(NOW);

        expect(outcome).toStrictEqual({ queued: 2 });
        expect(await seqsOf()).toStrictEqual([1, 3]);
        expect(effect.deliver).toHaveBeenCalledTimes(2);
    });

    it("matches a threadId argument on the event's own thread", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2, threadId: "t1" }, { seq: 3, threadId: "t2" }]);
        await subscribe(writeOf({ argumentsKey: '{"threadId":"t1"}', cursorSeq: 0, id: "sub_2", keyHash: "hash-2" }));

        await sweep(NOW);

        expect(await seqsOf()).toStrictEqual([2]);
    });

    it("queues a gap where retention has pruned events, then the events after it", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }]);
        await subscribe(writeOf());
        await retain([1, 2]);
        await seed([{ seq: 5 }]);

        await sweep(NOW);

        const rows = await deliveries();

        expect(
            rows.map((row: { kind: string; seq: number }) => [row.kind, row.seq]).toSorted((a: [string, number], b: [string, number]) => a[1] - b[1]),
        ).toStrictEqual([
            ["gap", 2],
            ["event", 5],
        ]);
    });

    it("queues no gap where a chat's events were deleted rather than pruned by retention", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }]);
        await subscribe(writeOf());
        await prune([1, 2]);
        await seed([{ seq: 5 }]);

        await sweep(NOW);

        expect(await seqsOf()).toStrictEqual([5]);
    });

    it("queues no gap for a hidden chat's expired events, and one for a visible chat's, through the real retention sweep", async () => {
        await approve();
        await subscribe(writeOf({ cursorSeq: 0 }));

        await harness.run(async (ctx: any) => {
            const hidden = await ctx.db.insert("threads", { deleted: true, deletedAt: 1, status: "active", title: "Trashed", userId: OWNER });
            const visible = await ctx.db.insert("threads", { deleted: false, status: "active", title: "Live", userId: OWNER });

            for (const [threadId, seq] of [
                [hidden, 1],
                [visible, 2],
            ] as const) {
                await ctx.db.insert("mcpEvents", {
                    // The hidden chat's event has expired. The visible one has not yet.
                    createdAt: seq === 1 ? 1 : Date.now(),
                    data: JSON.stringify({ threadId }),
                    eventId: `evt-${seq}`,
                    name: "run.failed",
                    seq,
                    threadId,
                    timestamp: 1,
                    userId: OWNER,
                });
            }

            await ctx.db.insert("mcpEventWatermarks", { seq: 2, userId: OWNER });
        });
        await harness.run(async (ctx: any) => await ctx.runMutation(pruneMcpEvents, {}));
        await sweep(NOW);

        // The hidden event is gone from the log, and retention reports no position for it: no gap.
        expect(await deliveries()).toHaveLength(0);
        expect(await prunedThroughNow()).toBe(0);

        // A second subscriber still behind the log, then the visible chat's event expires: retention reports it, and the gap is queued.
        await subscribe(writeOf({ cursorSeq: 0, id: "sub_2", keyHash: "hash-2" }), NOW + 1);
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.mcpEvents.findFirst({ where: { seq: 2, userId: OWNER } });

            await ctx.db.patch("mcpEvents", row._id, { createdAt: 1 });
        });
        await harness.run(async (ctx: any) => await ctx.runMutation(pruneMcpEvents, {}));
        await sweep(NOW + 2);

        const rows = await deliveries();

        expect(rows.map((row: { keyHash: string; kind: string; seq: number }) => [row.kind, row.keyHash, row.seq])).toStrictEqual([["gap", "hash-2", 2]]);
    });

    it("re-arms the shard when more than one scan batch of events follows, and not for an exactly full, exhausted page", async () => {
        await approve();
        await subscribe(writeOf({ cursorSeq: 0 }));

        const other = (from: number, count: number) =>
            Array.from({ length: count }, (_, index) => {
                return { name: "run.failed", seq: from + index };
            });

        await seed(other(1, SCAN_BATCH));
        await sweep(NOW);

        // Exactly one full page, nothing after it: the store reports it done, so the subscribe's expiry wake is all that is armed.
        expect(await censusDueAt()).toBe(NOW + TTL + 1);

        await seed(other(SCAN_BATCH + 1, SCAN_BATCH + 1));
        await sweep(NOW);

        // A full page with more behind it: the sweep is armed to come back for the rest.
        expect(await censusDueAt()).toBe(NOW);
    });

    it("sends each queued delivery once within its lease", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));

        const first = await sweep(NOW);
        const second = await sweep(NOW + 1000, first.effect);

        // One spy is shared by both sweeps, so the count is cumulative: the second sweep queued nothing.
        expect(first.effect.deliver).toHaveBeenCalledTimes(1);
        expect(second.effect.deliver).toHaveBeenCalledTimes(1);
        expect(LEASE_MS).toBeGreaterThan(10_000);
    });

    it("ends a subscription whose host left the allowlist, drops its deliveries, and sends the terminated notice", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.eventWebhookHosts.findFirst({ where: { host: HOST, userId: OWNER } });

            await ctx.db.delete("eventWebhookHosts", row._id);
        });

        const { effect } = await sweep(NOW + 1000);

        expect(effect.terminate).toHaveBeenCalledWith(expect.objectContaining({ url: CALLBACK_URL, userId: OWNER }));
        expect(await deliveries()).toHaveLength(0);
    });
});

describe("a sweep over a partial read, and hidden chats", () => {
    it("scans every subscription of a shard past one page, drains its orphans, and does not re-arm for the page alone", async () => {
        await approve();

        await harness.run(async (ctx: any) => {
            // More subscription rows than one read holds, inserted before the live one so it sits on a later page.
            for (let index = 0; index < MAX_SUBSCRIPTIONS + 1; index += 1) {
                await ctx.db.insert("eventWebhookSubscriptions", {
                    argumentsKey: "{}",
                    createdAt: NOW,
                    expiresAt: NOW - 1,
                    id: `old_${index}`,
                    keyHash: `old-${index}`,
                    minTimestamp: 0,
                    name: "run.completed",
                    principal: "key-1",
                    scanSeq: 0,
                    secretCiphertext: "ciphertext",
                    subscriptionLifetime: `old-life-${index}`,
                    updatedAt: NOW,
                    url: `https://${HOST}/${index}`,
                    userId: OWNER,
                });
            }

            await ctx.db.insert("eventWebhookSubscriptions", {
                argumentsKey: "{}",
                createdAt: NOW,
                expiresAt: NOW + TTL,
                id: "live",
                keyHash: "hash-1",
                minTimestamp: 0,
                name: "run.completed",
                principal: "key-1",
                scanSeq: 0,
                secretCiphertext: "ciphertext",
                subscriptionLifetime: "live-life",
                updatedAt: NOW,
                url: CALLBACK_URL,
                userId: OWNER,
            });
            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(7, "pending"), subscriptionLifetime: "live-life" });
            await ctx.db.insert("eventWebhookDeliveries", orphanRow(8, "pending"));
        });
        await seed([{ seq: 1 }]);

        const { effect } = await sweep(NOW);

        // The live subscription on the last page was scanned (seq 1 queued) and its pending row sent; the orphan is deleted, not sent.
        expect(await seqsOf()).toStrictEqual([1, 7]);
        expect(effect.deliver).toHaveBeenCalledTimes(2);
        // Nothing is left unread, so the shard is armed only for the leases, not for now.
        expect(await censusDueAt()).toBe(NOW + LEASE_MS);
    });

    it("neither scans nor sends a subscription row written before lifetimes existed, and sends no notice for it", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("eventWebhookSubscriptions", {
                argumentsKey: "{}",
                createdAt: NOW,
                expiresAt: NOW + TTL,
                id: "legacy",
                keyHash: "hash-1",
                minTimestamp: 0,
                name: "run.completed",
                principal: "key-1",
                scanSeq: 0,
                secretCiphertext: "ciphertext",
                updatedAt: NOW,
                url: CALLBACK_URL,
                userId: OWNER,
            });
            await ctx.db.insert("eventWebhookDeliveries", orphanRow(5, "pending"));
        });

        const { effect } = await sweep(NOW);

        expect(effect.deliver).not.toHaveBeenCalled();
        expect(effect.terminate).not.toHaveBeenCalled();
        expect(await deliveries()).toHaveLength(0);
        expect(await harness.run(async (ctx: any) => await ctx.db.eventWebhookSubscriptions.findFirst({ where: { userId: OWNER } }))).toMatchObject({
            id: "legacy",
        });
        expect(
            await harness.run(
                async (ctx: any) => await ctx.db.eventWebhookSubscriptions.findFirst({ where: { subscriptionLifetime: { isNull: true }, userId: OWNER } }),
            ),
        ).not.toBeNull();
    });

    it("arms the shard for the earliest lease it skipped, so a crashed send is retried when the lease lapses", async () => {
        await approve();
        await subscribe(writeOf());

        const lifetime = await lifetimeOf();

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(7, "pending"), leaseUntil: NOW + 5000, subscriptionLifetime: lifetime });
            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(8, "pending"), leaseUntil: NOW + 9000, subscriptionLifetime: lifetime });
        });

        const { effect } = await sweep(NOW);

        expect(effect.deliver).not.toHaveBeenCalled();
        expect(await censusDueAt()).toBe(NOW + 5000);
    });

    it("queues nothing for a locked chat's or a trashed chat's event, and still queues a visible chat's", async () => {
        await approve();
        await subscribe(writeOf({ cursorSeq: 0 }));

        await harness.run(async (ctx: any) => {
            const locked = await ctx.db.insert("threads", { deleted: false, lockedAt: NOW, status: "active", title: "Locked", userId: OWNER });
            const trashed = await ctx.db.insert("threads", { deleted: true, deletedAt: 1, status: "active", title: "Trashed", userId: OWNER });
            const visible = await ctx.db.insert("threads", { deleted: false, status: "active", title: "Live", userId: OWNER });

            for (const [threadId, seq] of [
                [locked, 1],
                [trashed, 2],
                [visible, 3],
            ] as const) {
                await ctx.db.insert("mcpEvents", {
                    createdAt: NOW,
                    data: JSON.stringify({ threadId }),
                    eventId: `evt-${seq}`,
                    name: "run.completed",
                    seq,
                    threadId,
                    timestamp: NOW,
                    userId: OWNER,
                });
            }
        });
        await sweep(NOW);

        expect(await seqsOf()).toStrictEqual([3]);
    });
});

describe("the claim", () => {
    it("returns the watermark: the scan position held back below the lowest pending delivery", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);

        const work = await claim(await idAt(2), NOW);

        expect(work).toMatchObject({ attempt: 1, cursorSeq: 0, kind: "event", name: "run.completed" });
        expect(work?.webhookId).toMatch(MESSAGE_ID);
    });

    it("does nothing for a delivery that already settled", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        await claim(id, NOW);
        await record(id, { category: "", kind: "delivered" }, NOW);

        expect(await claim(id, NOW)).toBeNull();
    });

    it("settles a delivery whose subscription has expired, sending nothing", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        expect(await claim(id, NOW + TTL + 1)).toBeNull();
        expect(await deliveryAt(1)).toMatchObject({ lastError: "subscription_ended", status: "abandoned" });
    });

    it("refuses a second claim while an attempt is in flight, and takes one once that attempt's lease lapses", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        expect(await claim(id, NOW)).toMatchObject({ attempt: 1 });
        expect(await claim(id, NOW + 1)).toBeNull();
        expect(await claim(id, NOW + LEASE_MS)).toMatchObject({ attempt: 2 });
    });

    it("sends a pruned event as a gap at its position, held below an earlier pending delivery", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        await retain([2]);

        expect(await claim(await idAt(2), NOW)).toMatchObject({ cursorSeq: 0, kind: "gap" });
    });

    it("abandons a delivery whose event was deleted with its chat, without a gap", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        await prune([2]);

        expect(await claim(await idAt(2), NOW)).toBeNull();
        expect(await deliveryAt(2)).toMatchObject({ lastError: "event_removed", status: "abandoned" });
    });

    it("abandons a queued delivery whose chat was locked or trashed after it was queued, handing the callback no event data", async () => {
        await approve();

        const [lockedId, trashedId, visibleId] = await harness.run(async (ctx: any) => [
            await ctx.db.insert("threads", { deleted: false, status: "active", title: "A", userId: OWNER }),
            await ctx.db.insert("threads", { deleted: false, status: "active", title: "B", userId: OWNER }),
            await ctx.db.insert("threads", { deleted: false, status: "active", title: "C", userId: OWNER }),
        ]);

        await seed([
            { seq: 1, threadId: lockedId },
            { seq: 2, threadId: trashedId },
            { seq: 3, threadId: visibleId },
        ]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        expect(await seqsOf()).toStrictEqual([1, 2, 3]);

        await harness.run(async (ctx: any) => {
            await ctx.db.patch("threads", lockedId, { lockedAt: NOW });
            await ctx.db.patch("threads", trashedId, { deleted: true, deletedAt: NOW });
        });

        expect(await claim(await idAt(1), NOW)).toBeNull();
        expect(await claim(await idAt(2), NOW)).toBeNull();
        expect(await deliveryAt(1)).toMatchObject({ attempts: 0, lastError: "event_hidden", status: "abandoned" });
        expect(await deliveryAt(2)).toMatchObject({ attempts: 0, lastError: "event_hidden", status: "abandoned" });
        expect(await claim(await idAt(3), NOW)).toMatchObject({ kind: "event" });
    });

    it("never claims a delivery the key's earlier lifetime queued, after an unsubscribe and a re-subscribe", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);

        const id = await idAt(1);

        await harness.run(async (ctx: any) => await unsubscribeOn(ctx, OWNER, "hash-1", NOW));
        // The same key again: its hash and subscription id are the same, its lifetime is not.
        await subscribe(writeOf({ cursorSeq: null }), NOW + 1);

        expect(await claim(id, NOW + 2)).toBeNull();
        expect(await deliveryAt(1)).toMatchObject({ lastError: "subscription_ended", status: "abandoned" });
    });

    it("never claims a delivery of an expired lifetime that a re-subscribe renewed", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);

        const id = await idAt(1);

        await subscribe(writeOf({ cursorSeq: null }), NOW + TTL + 1);

        expect(await claim(id, NOW + TTL + 2)).toBeNull();
        expect(await deliveryAt(1)).toMatchObject({ status: "abandoned" });
    });

    it("ignores another lifetime's pending rows in the watermark", async () => {
        await approve();
        await subscribe(writeOf());
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("eventWebhookDeliveries", orphanRow(2, "pending"));
            await ctx.db.insert("eventWebhookDeliveries", orphanRow(3, "pending"));
            await ctx.db.insert("eventWebhookDeliveries", orphanRow(4, "pending"));
        });

        const lifetime = await lifetimeOf();

        expect(await harness.run(async (ctx: any) => await watermarkFor(ctx, OWNER, "hash-1", lifetime, 10))).toBe(10);
    });

    it("holds the watermark below a pending delivery, however many settled rows the subscription has", async () => {
        await approve();
        const { keyHash } = writeOf();
        const cursor = await harness.run(async (ctx: any) => {
            const row = (seq: number, status: string) => {
                return {
                    attempts: 0,
                    createdAt: NOW,
                    eventId: `evt-${seq}`,
                    firstAttemptAt: 0,
                    keyHash,
                    kind: "event",
                    lastError: "",
                    leaseUntil: 0,
                    name: "run.completed",
                    nextAttemptAt: NOW,
                    seq,
                    status,
                    subscriptionLifetime: "life-1",
                    timestamp: NOW,
                    updatedAt: NOW,
                    userId: OWNER,
                    webhookId: "msg_test",
                };
            };

            for (let index = 0; index < 501; index += 1) {
                await ctx.db.insert("eventWebhookDeliveries", row(100 + index, "delivered"));
            }

            await ctx.db.insert("eventWebhookDeliveries", row(5, "pending"));

            return await watermarkFor(ctx, OWNER, keyHash, "life-1", 1000);
        });

        expect(cursor).toBe(4);
    });
});

describe("retries", () => {
    it("retries a failed attempt on the backoff, and abandons it once its attempts are used", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);
        let now = NOW;

        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
            const work = await claim(id, now);

            expect(work?.attempt).toBe(attempt);
            await record(id, { category: "http_5xx", kind: "failed" }, now);
            now += BACKOFF_MS[attempt - 1] ?? 0;
        }

        expect(await deliveryAt(1)).toMatchObject({ attempts: MAX_ATTEMPTS, lastError: "http_5xx", status: "abandoned" });
        expect(await claim(await idAt(1), now)).toBeNull();
    });

    it("waits the first backoff after a failure, and does not retry a refused answer", async () => {
        await approve();
        await seed([{ seq: 1 }, { seq: 2 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);

        const first = await idAt(1);

        await claim(first, NOW);
        await record(first, { category: "http_5xx", kind: "failed" }, NOW);

        expect(await deliveryAt(1)).toMatchObject({ nextAttemptAt: NOW + (BACKOFF_MS[0] ?? 0), status: "pending" });

        const second = await idAt(2);

        await claim(second, NOW);
        await record(second, { category: "gone", kind: "refused" }, NOW);

        expect(await deliveryAt(2)).toMatchObject({ attempts: 1, lastError: "gone", status: "abandoned" });
    });

    it("refuses a retry before its backoff has passed", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        await claim(id, NOW);
        await record(id, { category: "http_5xx", kind: "failed" }, NOW);

        expect(await claim(id, NOW + 1000)).toBeNull();
        expect(await claim(id, NOW + (BACKOFF_MS[0] ?? 0))).toMatchObject({ attempt: 2 });
    });

    it("abandons a retry that comes past the retry window, sending nothing", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        await claim(id, NOW);
        await record(id, { category: "http_5xx", kind: "failed" }, NOW);

        expect(await claim(id, NOW + RETRY_WINDOW_MS + 1)).toBeNull();
        expect(await deliveryAt(1)).toMatchObject({ lastError: "retry_budget_spent", status: "abandoned" });
    });

    it("ignores the outcome of an attempt that is not the row's current one", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        const id = await idAt(1);

        await claim(id, NOW);
        await harness.run(async (ctx: any) => await recordAttemptOn(ctx, id, 0, { category: "http_5xx", kind: "failed" }, NOW));

        expect(await deliveryAt(1)).toMatchObject({ attempts: 1, status: "pending" });
        expect(await claim(id, NOW + 1)).toBeNull();
    });
});

describe("ending a subscription", () => {
    it("unsubscribe deletes the row first, arms the shard, and the sweep then drains what was queued for it", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);

        expect(await harness.run(async (ctx: any) => await unsubscribeOn(ctx, OWNER, "hash-1", NOW + 5))).toBe(true);
        expect(await subscriptionCount()).toBe(0);
        expect(await deliveries()).toHaveLength(1);
        expect(await censusDueAt()).toBe(NOW + 5);

        const { effect } = await sweep(NOW + 6);

        expect(await deliveries()).toHaveLength(0);
        // The orphan is drained, not sent.
        expect(effect.deliver).not.toHaveBeenCalled();
    });

    it("drains more orphans than one batch over several sweeps, re-arming until none are left", async () => {
        await approve();
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < DRAIN_BATCH * 2 + 5; index += 1) {
                await ctx.db.insert("eventWebhookDeliveries", orphanRow(index + 1, "pending"));
            }
        });

        let sweeps = 0;

        while ((await deliveryCount()) > 0 && sweeps < 10) {
            await sweep(NOW);
            sweeps += 1;

            if ((await deliveryCount()) > 0) {
                expect(await censusDueAt()).toBe(NOW);
            }
        }

        // The first sweep drains one batch and deletes the due page it meets; the second finds the rest.
        expect(sweeps).toBe(2);
        expect(await deliveries()).toHaveLength(0);
    });

    it("keeps a live subscription's rows while draining another lifetime's", async () => {
        await approve();
        await seed([{ seq: 1 }]);
        await subscribe(writeOf({ cursorSeq: 0 }));
        await sweep(NOW);
        await harness.run(async (ctx: any) => await ctx.db.insert("eventWebhookDeliveries", orphanRow(9, "pending")));

        await sweep(NOW + 1);

        expect(await seqsOf()).toStrictEqual([1]);
    });
});

describe("settled rows", () => {
    it("deletes delivered and abandoned rows past their retention, in bounded batches, and keeps recent and pending ones", async () => {
        await approve();
        await subscribe(writeOf());

        const lifetime = await lifetimeOf();
        const old = NOW - SETTLED_RETENTION_MS - 1;

        await harness.run(async (ctx: any) => {
            for (let index = 0; index < DRAIN_BATCH + 3; index += 1) {
                await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(index + 10, "delivered", old), subscriptionLifetime: lifetime });
            }

            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(1, "abandoned", old), subscriptionLifetime: lifetime });
            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(2, "delivered", NOW), subscriptionLifetime: lifetime });
            await ctx.db.insert("eventWebhookDeliveries", { ...orphanRow(3, "pending", old), subscriptionLifetime: lifetime });
        });
        await sweep(NOW);

        // 1003 delivered + 1 abandoned + 1 recent delivered + 1 pending were inserted; one batch of DRAIN_BATCH delivered rows and the abandoned one are gone.
        expect(await deliveryCount()).toBe(5);
        expect(await censusDueAt()).toBe(NOW);

        await sweep(NOW);

        expect(await seqsOf()).toStrictEqual([2, 3]);
    });
});
