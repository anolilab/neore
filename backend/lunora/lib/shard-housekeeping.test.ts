import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { CHECKPOINT_KEEP_MS } from "../acp/lib/constants";
import { REDRIVE_AFTER_MS } from "../acp/lib/gateway-token";
import { recordCheckpointEvent } from "../acp/lib/checkpoint-rows";
import { RATE_LIMIT_RETENTION_MS, RATE_LIMIT_SWEEP_PAGE, sweepDormantShardRateLimits, sweepExpiredRateLimits } from "./rate-limit-sweep";
import { createRatelimit, getRateLimitKey } from "./rate-limiter";
import { internalMutation } from "../_generated/server";
import { v } from "lunorash/server";
import { runInShard } from "./shard-context";
import { MERGE_STALL_MS, recordGuestMerge } from "./account-merge";
import {
    dispatchDormantRateLimitSweeps,
    dispatchDueShards,
    dispatchShardHousekeeping,
    DISPATCH_BATCH,
    HOUSEKEEPING_HORIZON_MS,
    HOUSEKEEPING_IDLE_INTERVAL_MS,
    markRateLimitsPending,
    RATE_LIMITS_PENDING_RETRY_MS,
    needsHousekeeping,
    noteShardDue,
    retryShardDue,
    runShardHousekeeping,
    runShardTick,
    settleRateLimitsPending,
} from "./shard-housekeeping";

const enqueued = vi.hoisted(() => [] as { args: Record<string, unknown>; options: { delayMs?: number; shardKey?: string }; path: string }[]);

vi.mock(
    import("./job-queue"),
    () =>
        ({
            enqueueJob: async (reference: { __lunoraRef: string }, args: Record<string, unknown>, options: { delayMs?: number; shardKey?: string } = {}) => {
                enqueued.push({ args, options, path: reference.__lunoraRef });
            },
        }) as never,
);

// The `user` table is `.global()`, which this harness does not hold: a merge's new account counts as present.
vi.mock(import("../auth/lib/merge-destination"), () => ({ isMergeDestination: async () => true, isMergeSource: async () => true }) as never);

// The shard tick's own steps run as registered procedures; the dispatch targets stay plain references, so their paths show.
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "source_control_freshness_internal", await import("../source-control/freshness-internal"));
    registerModule(registry, "triggers_schedule", await import("../triggers/schedule"));
    registerModule(registry, "triggers_functions", await import("../triggers/functions"));
    registerModule(registry, "triggers_events", await import("../triggers/events"));
    registerModule(registry, "acp_ingest", await import("../acp/ingest"));
    const { revokeTokensOfClosedAccount } = await import("../acp/gateway-token-eligibility");
    const { sweepGatewayRevokes } = await import("../acp/gateway-token");

    registry.set("acp_gateway_token_eligibility:revokeTokensOfClosedAccount", revokeTokensOfClosedAccount);
    registry.set("acp_gateway_token:sweepGatewayRevokes", sweepGatewayRevokes);
    registerModule(registry, "acp_checkpoints", await import("../acp/checkpoints"));
    registerModule(registry, "usage_gdpr", await import("../usage/gdpr"));
    registerModule(registry, "workflow_engine", await import("../workflow/engine"));
    const { resumeStalledGuestMergesOnTick } = await import("./account-merge");

    registry.set("lib_account_merge:resumeStalledGuestMergesOnTick", resumeStalledGuestMergesOnTick);
    const { sweepMemoryCleanups } = await import("../memory/functions");

    registry.set("memory_functions:sweepMemoryCleanups", sweepMemoryCleanups);
    const { reapExpiredEventSubscriptions } = await import("../public-api/event-webhooks");

    registry.set("public_api_event_webhooks:reapExpiredEventSubscriptions", reapExpiredEventSubscriptions);
});

const NOW = 10_000_000_000;

describe("needsHousekeeping", () => {
    it("sweeps a shard never swept", () => {
        expect(needsHousekeeping({ lastActiveAt: NOW - 1000 }, NOW)).toBe(true);
    });

    it("sweeps a shard active since its last sweep", () => {
        expect(needsHousekeeping({ housekeptAt: NOW - 60_000, lastActiveAt: NOW - 1000 }, NOW)).toBe(true);
    });

    it("skips an idle shard swept recently, and sweeps it again after a day", () => {
        expect(needsHousekeeping({ housekeptAt: NOW - 60_000, lastActiveAt: NOW - 120_000 }, NOW)).toBe(false);
        expect(needsHousekeeping({ housekeptAt: NOW - HOUSEKEEPING_IDLE_INTERVAL_MS, lastActiveAt: NOW - 2 * HOUSEKEEPING_IDLE_INTERVAL_MS }, NOW)).toBe(true);
    });

    it("drops a shard idle past the horizon", () => {
        expect(needsHousekeeping({ lastActiveAt: NOW - HOUSEKEEPING_HORIZON_MS - 1 }, NOW)).toBe(false);
    });
});

describe("the gateway tokens of a suspended account", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(async () => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
        harness = lunoraTest(schema as never);
        enqueued.length = 0;
        await harness.run(async (ctx: any) => {
            await ctx.db.insert(
                "user",
                { _id: "user", banned: true, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                { allowExplicitId: true },
            );
            await ctx.db.insert("acpGatewayTokens", {
                budget: 1,
                createdAt: NOW,
                deviceId: "device-1",
                expiresAt: NOW + 60 * 60 * 1000,
                heldUntil: NOW + 60 * 60 * 1000,
                hostSessionId: "s1",
                keyHash: "hash",
                organizationId: "org-1",
                state: "active",
                threadId: "thread-1",
                userId: "user",
            });
        });
    });

    afterEach(() => {
        harness.close();
        vi.useRealTimers();
    });

    const tokenState = async () =>
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpGatewayTokens.findFirst({});

            return row.state;
        });

    it("are revoked by the shard's tick, which wakes again for the gateway's answer", async () => {
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        await expect(tokenState()).resolves.toBe("revoked");
        expect(enqueued.map(({ path }) => path)).toContain("acp_gateway_token:revokeGatewayToken");
        await expect(harness.run(async (ctx: any) => await ctx.db.shardActivity.findFirst({ where: { shardKey: "user" } }))).resolves.toMatchObject({
            nextDueAt: NOW + REDRIVE_AFTER_MS,
        });
    });

    it.each([
        ["revoked in the same tick", {}],
        ["still owed the gateway's answer", { revokedAt: NOW - REDRIVE_AFTER_MS, revokePendingSince: NOW - REDRIVE_AFTER_MS, state: "revoked" }],
    ])("keep their next wake when %s, ahead of a task due later, on a shard whose due time has passed", async (_when, token) => {
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.acpGatewayTokens.findFirst({});

            await ctx.db.patch("acpGatewayTokens", row._id, token);
            // Left in place by a dispatch that read an earlier one, as a suspension's is (`noteShardDue` never moves a passed time).
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW - 1000, nextDueAt: NOW - 1000, shardKey: "user" });
            await ctx.db.insert("tasks", {
                attemptCount: 0,
                createdAt: 0,
                cronExpression: "0 9 * * *",
                dependsOn: [],
                description: "",
                nextRunAt: NOW + 24 * 60 * 60 * 1000,
                recurring: true,
                status: "todo",
                title: "T",
                updatedAt: NOW,
                userId: "user",
            });
        });
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        await expect(harness.run(async (ctx: any) => await ctx.db.shardActivity.findFirst({ where: { shardKey: "user" } }))).resolves.toMatchObject({
            nextDueAt: NOW + REDRIVE_AFTER_MS,
        });
    });

    it("are revoked by its housekeeping", async () => {
        await runInShard("user", async () => await harness.action(async (ctx: any) => await ctx.runAction(runShardHousekeeping, {})));

        await expect(tokenState()).resolves.toBe("revoked");
    });
});

describe("a coding agent's turn whose computer may go silent", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
        harness = lunoraTest(schema as never);
        enqueued.length = 0;
    });

    afterEach(() => {
        harness.close();
        vi.useRealTimers();
    });

    it("keeps its own wake, ahead of a task due later, on a shard whose due time has passed", async () => {
        const expiresAt = NOW + 3 * 60 * 1000;

        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { model: "m", status: "running", title: "t", userId: "user" });

            await ctx.db.insert("persistentStreams", {
                expiresAt,
                hostState: "running",
                hostTurnId: "t1",
                messageId: "m1",
                producer: "host",
                runSeq: 1,
                status: "streaming",
                streamingConfig: { contentType: "text", model: "host" },
                threadId,
                userId: "user",
            });
            // Left in place by a dispatch that read an earlier one (`noteShardDue` never moves a passed time).
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW - 1000, nextDueAt: NOW - 1000, shardKey: "user" });
            await ctx.db.insert("tasks", {
                attemptCount: 0,
                createdAt: 0,
                cronExpression: "0 9 * * *",
                dependsOn: [],
                description: "",
                nextRunAt: NOW + 24 * 60 * 60 * 1000,
                recurring: true,
                status: "todo",
                title: "T",
                updatedAt: NOW,
                userId: "user",
            });
        });
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        await expect(harness.run(async (ctx: any) => await ctx.db.shardActivity.findFirst({ where: { shardKey: "user" } }))).resolves.toMatchObject({
            nextDueAt: expiresAt,
        });
    });
});

describe("the dormant-shard rate-limit sweep", () => {
    const DORMANT = NOW - HOUSEKEEPING_HORIZON_MS - 24 * 60 * 60 * 1000;

    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
        harness = lunoraTest(schema as never);
        enqueued.length = 0;
    });

    afterEach(() => {
        harness.close();
        vi.useRealTimers();
    });

    const census = async (rows: Record<string, unknown>[]): Promise<void> => {
        await harness.run(async (ctx: any) => {
            for (const row of rows) {
                await ctx.db.insert("shardActivity", row);
            }
        });
    };

    interface Scheduled {
        args: Record<string, unknown>;
        path: string;
        shardKey?: string;
    }

    const dispatch = async (args: Record<string, unknown> = {}): Promise<{ dispatched: number; scheduled: Scheduled[] }> =>
        await harness.run(async (ctx: any) => {
            const scheduled: Scheduled[] = [];

            ctx.scheduler.runAfter = async (
                _delay: number,
                reference: { __lunoraRef: string },
                scheduledArgs: Record<string, unknown>,
                options?: { shardKey?: string },
            ) => {
                scheduled.push({ args: scheduledArgs, path: reference.__lunoraRef, shardKey: options?.shardKey });

                return "job";
            };

            const { dispatched } = await ctx.runMutation(dispatchDormantRateLimitSweeps, args);

            return { dispatched, scheduled };
        });

    const sweeps = (run: { scheduled: Scheduled[] }) => run.scheduled.filter((job) => job.path.endsWith("sweepDormantShardRateLimits"));
    const hops = (run: { scheduled: Scheduled[] }) => run.scheduled.filter((job) => job.path.endsWith("dispatchDormantRateLimitSweeps"));

    it("sends the sweep to a flagged dormant shard only, never to one housekeeping still visits or one already emptied", async () => {
        await census([
            { lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" },
            { lastActiveAt: NOW - 60_000, rateLimitsPending: true, shardKey: "active" },
            { lastActiveAt: NOW - HOUSEKEEPING_HORIZON_MS, rateLimitsPending: true, shardKey: "at-horizon" },
            { lastActiveAt: DORMANT, rateLimitsPending: false, shardKey: "emptied" },
            { lastActiveAt: DORMANT, shardKey: "never-charged" },
        ]);

        const { dispatched, scheduled } = await dispatch();

        expect(dispatched).toBe(1);
        expect(scheduled).toStrictEqual([{ args: {}, path: "lib_rate_limit_sweep:sweepDormantShardRateLimits", shardKey: "dormant" }]);
    });

    it("reads only flagged rows: a full page of emptied shards ahead of a flagged one does not hide it", async () => {
        await census([
            ...Array.from({ length: DISPATCH_BATCH }, (_, index) => {
                return { lastActiveAt: DORMANT - 1000 - index, rateLimitsPending: false, shardKey: `emptied-${index}` };
            }),
            { lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "flagged" },
        ]);

        const run = await dispatch();

        expect(sweeps(run).map((job) => job.shardKey)).toStrictEqual(["flagged"]);
        expect(hops(run)).toStrictEqual([]);
    });

    it("pages by (lastActiveAt, id): every flagged shard is visited, through ties and a shard turning active between pages", async () => {
        await census(
            Array.from({ length: DISPATCH_BATCH + 5 }, (_, index) => {
                return { lastActiveAt: DORMANT - (index % 3), rateLimitsPending: true, shardKey: `user-${index}` };
            }),
        );

        const first = await dispatch();

        expect(first.dispatched).toBe(DISPATCH_BATCH);
        expect(hops(first)).toHaveLength(1);
        expect(hops(first)[0]!.args).toStrictEqual({
            after: { id: expect.any(String), lastActiveAt: expect.any(Number) },
            before: NOW - HOUSEKEEPING_HORIZON_MS,
        });

        // A shard from the first page comes back: it leaves the dormant range, which an offset cursor would turn into a skipped shard.
        await harness.run(async (ctx: any) => {
            const { shardActivity } = ctx.db;
            const row = await shardActivity.findFirst({ where: { shardKey: sweeps(first)[0]!.shardKey } });

            await ctx.db.patch("shardActivity", row._id, { lastActiveAt: NOW });
        });

        const second = await dispatch(hops(first)[0]!.args);

        expect(second.dispatched).toBe(5);
        expect(hops(second)).toStrictEqual([]);
        expect(new Set([...sweeps(first), ...sweeps(second)].map((job) => job.shardKey)).size).toBe(DISPATCH_BATCH + 5);
    });

    const pendingOf = async (shardKey: string): Promise<boolean | undefined> =>
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.shardActivity.findFirst({ where: { shardKey } });

            return row?.rateLimitsPending;
        });

    const sweepOn = async (shardKey: string): Promise<{ cleared: boolean; deleted: number; left: number; pending: boolean | undefined }> => {
        const result = await runInShard(
            shardKey,
            async () =>
                await harness.run(async (ctx: any) => {
                    ctx.scheduler.runAfter = async () => "job";

                    const swept = await ctx.runMutation(sweepDormantShardRateLimits, {});
                    const left = await ctx.db.query("rateLimits").collect();

                    return { ...swept, left: left.length };
                }),
        );

        return { ...result, pending: await pendingOf(shardKey) };
    };

    it("deletes the shard's expired rows and turns the flag off once nothing is left", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" }]);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("rateLimits", { key: "old", ts: NOW - RATE_LIMIT_RETENTION_MS - 1, value: 1 });
        });

        expect(await sweepOn("dormant")).toStrictEqual({ cleared: true, deleted: 1, left: 0, pending: false });
    });

    it("keeps the flag on while a row is still inside its window, so the shard is visited again", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" }]);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("rateLimits", { key: "old", ts: NOW - RATE_LIMIT_RETENTION_MS - 1, value: 1 });
            await ctx.db.insert("rateLimits", { key: "live", ts: NOW - 1000, value: 1 });
        });

        expect(await sweepOn("dormant")).toStrictEqual({ cleared: false, deleted: 1, left: 1, pending: true });
    });

    it("visits an emptied shard again once a charge adds a row, though the charge did not move lastActiveAt", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" }]);

        const swept = await sweepOn("dormant");
        const idle = await dispatch();

        expect(swept.pending).toBe(false);
        expect(idle.dispatched).toBe(0);

        // A guest's post on the owner's shard: charged there, with no activity note.
        await runInShard("dormant", async () => {
            await harness.run(async (ctx: any) => {
                await createRatelimit(getRateLimitKey("guest/message", "public"), ctx.db).limit("share:link");
            });
        });

        expect(await pendingOf("dormant")).toBe(true);
        const run = await dispatch();

        expect(sweeps(run).map((job) => job.shardKey)).toStrictEqual(["dormant"]);
    });

    it("settles the flag in the continuation of a dormant sweep that needed more than one page", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" }]);
        await harness.run(async (ctx: any) => {
            for (let index = 0; index <= RATE_LIMIT_SWEEP_PAGE; index += 1) {
                await ctx.db.insert("rateLimits", { key: `old-${index}`, ts: NOW - RATE_LIMIT_RETENTION_MS - 1 - index, value: 1 });
            }
        });

        const next: Record<string, unknown>[] = [];
        const runOnShard = async (run: (ctx: any) => Promise<unknown>) =>
            await runInShard(
                "dormant",
                async () =>
                    await harness.run(async (ctx: any) => {
                        ctx.scheduler.runAfter = async (_delay: number, _reference: unknown, args: Record<string, unknown>) => {
                            next.push(args);

                            return "job";
                        };

                        return await run(ctx);
                    }),
            );

        expect(await runOnShard(async (ctx) => await ctx.runMutation(sweepDormantShardRateLimits, {}))).toStrictEqual({
            cleared: false,
            deleted: RATE_LIMIT_SWEEP_PAGE,
        });
        expect(await pendingOf("dormant")).toBe(true);
        expect(next).toStrictEqual([{ dormant: true }]);

        expect(await runOnShard(async (ctx) => await ctx.runMutation(sweepExpiredRateLimits, next[0]))).toBe(1);
        expect(await pendingOf("dormant")).toBe(false);
    });

    it("retries a census write that failed after a charge added a row, so the flag still goes on", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: false, shardKey: "dormant" }]);

        await runInShard("dormant", async () => {
            await harness.run(async (ctx: any) => {
                // The charge's own table works; the census read beside it fails.
                const database = new Proxy(ctx.db, {
                    get: (target, property) => {
                        if (property === "shardActivity") {
                            return {
                                findFirst: async () => {
                                    throw new Error("D1 unavailable");
                                },
                            };
                        }

                        const value: unknown = Reflect.get(target, property, target);

                        return typeof value === "function" ? value.bind(target) : value;
                    },
                });

                const { ok } = await createRatelimit(getRateLimitKey("guest/message", "public"), database).limit("share:link");

                expect(ok).toBe(true);
            });
        });

        expect(await pendingOf("dormant")).toBe(false);
        expect(enqueued).toStrictEqual([
            {
                args: { shardKey: "dormant" },
                options: { delayMs: expect.any(Number), shardKey: "dormant" },
                path: "lib_shard_housekeeping:markRateLimitsPending",
            },
        ]);

        await runInShard("dormant", async () => {
            await harness.run(async (ctx: any) => await ctx.runMutation(markRateLimitsPending, enqueued[0]!.args));
        });

        expect(await pendingOf("dormant")).toBe(true);
    });

    it("retries putting the flag back when a charge raced the sweep and that write failed", async () => {
        await census([{ lastActiveAt: DORMANT, rateLimitsPending: true, shardKey: "dormant" }]);

        await runInShard("dormant", async () => {
            await harness.run(async (ctx: any) => {
                let reads = 0;
                let patches = 0;
                // Empty on the sweep's first two reads; a racing charge's row shows up on the re-check. The write that clears
                // the flag lands; the one that puts it back fails.
                const database = new Proxy(ctx.db, {
                    get: (target, property) => {
                        if (property === "query") {
                            return (table: string) => {
                                if (table !== "rateLimits") {
                                    return target.query(table);
                                }

                                return {
                                    first: async () => {
                                        reads += 1;

                                        return reads <= 1 ? null : { key: "raced" };
                                    },
                                };
                            };
                        }

                        if (property === "patch") {
                            return async (...args: unknown[]) => {
                                patches += 1;

                                if (patches > 1) {
                                    throw new Error("D1 unavailable");
                                }

                                return await target.patch(...args);
                            };
                        }

                        const value: unknown = Reflect.get(target, property, target);

                        return typeof value === "function" ? value.bind(target) : value;
                    },
                });

                expect(await settleRateLimitsPending({ db: database }, "dormant")).toBe(false);
            });
        });

        expect(await pendingOf("dormant")).toBe(false);
        expect(enqueued).toStrictEqual([
            {
                args: { shardKey: "dormant" },
                options: { delayMs: expect.any(Number), shardKey: "dormant" },
                path: "lib_shard_housekeeping:markRateLimitsPending",
            },
        ]);
    });
});

describe("a stalled guest merge behind more active shards", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
        harness = lunoraTest(schema as never);
        enqueued.length = 0;
    });

    afterEach(() => {
        harness.close();
        vi.useRealTimers();
    });

    /** What a root dispatch schedules, by shard. */
    const dispatchWith = async (reference: unknown): Promise<{ path: string; shardKey?: string }[]> =>
        await harness.run(async (ctx: any) => {
            const scheduled: { path: string; shardKey?: string }[] = [];

            ctx.scheduler.runAfter = async (_delay: number, target: { __lunoraRef: string }, _args: unknown, options?: { shardKey?: string }) => {
                scheduled.push({ path: target.__lunoraRef, shardKey: options?.shardKey });

                return "job";
            };

            await ctx.runMutation(reference, {});

            return scheduled;
        });

    const dueOf = async (shardKey: string): Promise<number | undefined> =>
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.shardActivity.findFirst({ where: { shardKey } });

            return row?.nextDueAt ?? undefined;
        });

    it("is reached by the minute tick, which the housekeeping dispatch's most-recent page never gets to", async () => {
        // The merge is handed over on the new account's shard: its progress record arms the shard's timed work.
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(recordGuestMerge, { from: "guest", to: "user" })));

        expect(await dueOf("user")).toBe(NOW + MERGE_STALL_MS);

        // Its job dies; over the next hour more than a housekeeping page of shards turn active, each swept since.
        vi.setSystemTime(NOW + MERGE_STALL_MS + 60_000);
        await harness.run(async (ctx: any) => {
            const user = await ctx.db.shardActivity.findFirst({ where: { shardKey: "user" } });

            await ctx.db.patch("shardActivity", user._id, { housekeptAt: NOW });

            for (let index = 0; index < DISPATCH_BATCH * 5 + 1; index += 1) {
                await ctx.db.insert("shardActivity", { housekeptAt: Date.now(), lastActiveAt: Date.now() - 1000 - index, shardKey: `newer-${index}` });
            }
        });
        vi.setSystemTime(NOW + HOUSEKEEPING_IDLE_INTERVAL_MS);

        // Housekeeping reads the most recently active page only: the merge's shard is behind it.
        const housekept = await dispatchWith(dispatchShardHousekeeping);

        expect(housekept.map((job) => job.shardKey)).not.toContain("user");

        // The minute dispatch reads by due time and reaches it.
        expect(await dispatchWith(dispatchDueShards)).toContainEqual({ path: "lib_shard_housekeeping:runShardTick", shardKey: "user" });

        // There the tick restarts the merge and arms the shard again for the restarted job's stall.
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        expect(enqueued.filter((job) => job.path.endsWith("runGuestMerge"))).toStrictEqual([
            { args: { from: "guest", to: "user" }, options: { shardKey: "user" }, path: "lib_account_merge:runGuestMerge" },
        ]);
        expect(await dueOf("user")).toBe(Date.now() + MERGE_STALL_MS);
    });

    it("leaves a due time saved between the dispatch's read and its clear armed, so the merge it records is still checked", async () => {
        const due = NOW - 60_000;

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: due, shardKey: "user" });
        });

        // A merge's progress is saved on the shard right after the dispatch read the census row, before it clears it.
        const scheduled = await harness.run(async (ctx: any) => {
            const facade = ctx.db.shardActivity;
            const read = facade.findMany;
            const sent: { path: string; shardKey?: string }[] = [];

            facade.findMany = async (...args: unknown[]) => {
                facade.findMany = read;
                const page = await read(...args);

                await noteShardDue({ db: ctx.db }, Date.now() + MERGE_STALL_MS, "user", { rearmPassed: true });

                return page;
            };
            ctx.scheduler.runAfter = async (_delay: number, target: { __lunoraRef: string }, _args: unknown, options?: { shardKey?: string }) => {
                sent.push({ path: target.__lunoraRef, shardKey: options?.shardKey });

                return "job";
            };

            try {
                await ctx.runMutation(dispatchDueShards, {});
            } finally {
                facade.findMany = read;
            }

            return sent;
        });

        expect(scheduled).toStrictEqual([{ path: "lib_shard_housekeeping:runShardTick", shardKey: "user" }]);
        // Still due, so the next dispatch sends the tick again, by when the saved progress is there to see.
        expect(await dueOf("user")).toBeLessThanOrEqual(NOW);
        expect(await dispatchWith(dispatchDueShards)).toStrictEqual([{ path: "lib_shard_housekeeping:runShardTick", shardKey: "user" }]);
    });

    it("leaves a passed due time alone for any caller other than a merge's progress save, so it writes nothing", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000, shardKey: "user" });
        });

        const patched = await harness.run(async (ctx: any) => {
            const patch = ctx.db.patch.bind(ctx.db);
            let calls = 0;

            ctx.db.patch = async (...args: unknown[]) => {
                calls += 1;

                return await patch(...args);
            };
            await noteShardDue({ db: ctx.db }, Date.now() + MERGE_STALL_MS, "user");

            return calls;
        });

        expect(patched).toBe(0);
        expect(await dueOf("user")).toBe(NOW - 60_000);
    });

    it("replaces a passed due time left armed for the dispatch with the tick's own next time, so the shard is not woken again", async () => {
        // A due time a save moved by a millisecond while the dispatch read it: still passed when the tick it sent runs.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000 + 1, shardKey: "user" });
        });
        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(recordGuestMerge, { from: "guest", to: "user" })));

        expect(await dueOf("user")).toBeLessThanOrEqual(NOW);

        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        expect(await dueOf("user")).toBe(NOW + MERGE_STALL_MS);
        expect(await dispatchWith(dispatchDueShards)).toStrictEqual([]);
    });

    it("leaves a due time a merge's save moves during the tick armed, so the merge it records is checked by the next tick", async () => {
        // Unrelated work much later (retained rows): the tick's own next time, which must not stand in for the merge's check.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000, retentionDueAt: NOW + 10 * 60 * 60 * 1000, shardKey: "user" });
        });

        const original = registry.get("lib_account_merge:resumeStalledGuestMergesOnTick");

        // The tick's merge check has run when the save lands: it saw none of what the save records.
        registry.set(
            "lib_account_merge:resumeStalledGuestMergesOnTick",
            internalMutation
                .input({})
                .output(v.any())
                .mutation(async ({ ctx }) => {
                    const checked = await ctx.runMutation(original as never, {});

                    await noteShardDue(ctx as never, Date.now() + MERGE_STALL_MS, "user", { rearmPassed: true });

                    return checked;
                }),
        );

        try {
            await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));
        } finally {
            registry.set("lib_account_merge:resumeStalledGuestMergesOnTick", original);
        }

        // Not the passed time the tick read, so not replaced: still due, and the next dispatch sends the tick again.
        expect(await dueOf("user")).toBe(NOW - 60_000 + 1);
        expect(await dispatchWith(dispatchDueShards)).toStrictEqual([{ path: "lib_shard_housekeeping:runShardTick", shardKey: "user" }]);
    });

    it("works a memory cleanup on a shard past the housekeeping horizon, and wakes it again for the next one", async () => {
        const dormant = NOW - HOUSEKEEPING_HORIZON_MS - 1000;

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: dormant, nextDueAt: NOW - 60_000, shardKey: "user" });
            await ctx.db.insert("memoryCleanups", { dueAt: NOW - 1000, frontier: [], kind: "chain", userId: "user" });
        });
        expect(needsHousekeeping({ lastActiveAt: dormant }, NOW)).toBe(false);

        await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

        // A job for the record, and the shard woken for the record's new due time, not left unwoken until its owner is active.
        expect(harness.scheduler.list().filter((job) => job.functionPath?.includes("runMemoryCleanup") === true)).toHaveLength(1);
        expect(await dueOf("user")).toBeGreaterThan(NOW);

        // Once that time comes, the root dispatch sends the tick to the shard whatever its owner's last activity.
        await harness.run(async (ctx: any) => {
            const row = await ctx.db.shardActivity.findFirst({ where: { shardKey: "user" } });

            await ctx.db.patch("shardActivity", row._id, { nextDueAt: NOW - 1 });
        });
        expect(await dispatchWith(dispatchDueShards)).toContainEqual({ path: "lib_shard_housekeeping:runShardTick", shardKey: "user" });
    });

    describe("checkpoint rows", () => {
        const KEEP = CHECKPOINT_KEEP_MS;
        const row = (capturedAt: number, index: number) => {
            return {
                before: { status: "recorded" as const },
                capturedAt,
                checkpointId: `ckpt_${String(index).padStart(40, "0")}`,
                deviceId: "00000000-0000-4000-8000-000000000001",
                folderId: "f1",
                messageId: `m${String(index)}`,
                sessionId: "00000000-0000-4000-8000-000000000002",
                state: "ready" as const,
                threadId: "00000000-0000-4000-8000-000000000003",
                turnId: `t${String(index)}`,
                userId: "user",
            };
        };
        const checkpointRows = async (): Promise<string[]> =>
            await harness.run(async (ctx: any) => {
                const { page } = await ctx.db.acpCheckpoints.findMany({ where: { userId: "user" } });

                return page.map((r: any) => r.checkpointId as string);
            });

        it("removes the expired ones on a shard past the housekeeping horizon, and wakes it exactly when the next one expires", async () => {
            const dormant = NOW - HOUSEKEEPING_HORIZON_MS - 1000;
            // One expired, one with 5 days left: the dormant shard's owner has not been seen for longer than the horizon, so no daily visit will come.
            const expired = NOW - KEEP - 1000;
            const later = NOW - KEEP + 5 * 24 * 60 * 60 * 1000;

            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: dormant, nextDueAt: NOW - 60_000, shardKey: "user" });
                await ctx.db.insert("acpCheckpoints", row(expired, 1));
                await ctx.db.insert("acpCheckpoints", row(later, 2));
            });
            expect(needsHousekeeping({ lastActiveAt: dormant }, NOW)).toBe(false);

            await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

            expect(await checkpointRows()).toEqual([`ckpt_${"2".padStart(40, "0")}`]);
            // Woken when the remaining one expires (`capturedAt` plus its keep, and a millisecond: a row is gone only once it is older than that).
            expect(await dueOf("user")).toBe(later + KEEP + 1);
        });

        it("arms the shard for now when a page of expired rows did not finish", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000, shardKey: "user" });

                for (let index = 1; index <= 201; index += 1) {
                    await ctx.db.insert("acpCheckpoints", row(NOW - KEEP - 1000 - index, index));
                }
            });

            await runInShard("user", async () => await harness.run(async (ctx: any) => await ctx.runMutation(runShardTick, {})));

            expect(await checkpointRows()).toHaveLength(1);
            // Left over from the first page: the re-arm is the earliest allowed (`MIN_TICK_INTERVAL_MS` after now), exactly. The seeded time was in the past, so a
            // tick that did not re-arm would leave `NOW - 60_000` here and fail this.
            expect(await dueOf("user")).toBe(NOW + 60_000);
        });

        it("arms the shard for the new row's expiry when a checkpoint is recorded", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, shardKey: "user" });
            });
            await runInShard(
                "user",
                async () =>
                    await harness.run(
                        async (ctx: any) =>
                            await recordCheckpointEvent(
                                ctx,
                                {
                                    event: { id: `ckpt_${"3".padStart(40, "0")}`, kind: "checkpoint", state: "before", status: "recorded" },
                                    messageId: "m3",
                                    session: {
                                        _id: "00000000-0000-4000-8000-000000000002",
                                        deviceId: "00000000-0000-4000-8000-000000000001",
                                        folderId: "f1",
                                        threadId: "00000000-0000-4000-8000-000000000003",
                                        userId: "user",
                                    } as never,
                                    turnId: "t3",
                                },
                                NOW,
                            ),
                    ),
            );

            expect(await dueOf("user")).toBe(NOW + KEEP + 1);
        });
    });

    describe("a census write that fails", () => {
        const KEEP = CHECKPOINT_KEEP_MS;
        /** Runs `work` with every write to the census failing, as an outage of that table would. */
        const withCensusDown = async (ctx: any, work: () => Promise<unknown>): Promise<void> => {
            const { patch } = ctx.db;

            ctx.db.patch = async (table: string, ...rest: unknown[]) => {
                if (table === "shardActivity") {
                    throw new Error("the census is unavailable");
                }

                return await patch.call(ctx.db, table, ...rest);
            };

            try {
                await work();
            } finally {
                ctx.db.patch = patch;
            }
        };
        const retries = () => enqueued.filter((job) => job.path === "lib_shard_housekeeping:retryShardDue");

        it("leaves a retry for the tick's re-arm, which arms the shard for the checkpoint left once it runs", async () => {
            const later = NOW - KEEP + 5 * 24 * 60 * 60 * 1000;

            await harness.run(async (ctx: any) => {
                // The dispatch cleared the due time before sending the tick.
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW - HOUSEKEEPING_HORIZON_MS - 1000, shardKey: "user" });
                await ctx.db.insert("acpCheckpoints", {
                    before: { status: "recorded" },
                    capturedAt: later,
                    checkpointId: `ckpt_${"1".padStart(40, "0")}`,
                    deviceId: "00000000-0000-4000-8000-000000000001",
                    folderId: "f1",
                    messageId: "m1",
                    sessionId: "00000000-0000-4000-8000-000000000002",
                    state: "ready",
                    threadId: "00000000-0000-4000-8000-000000000003",
                    turnId: "t1",
                    userId: "user",
                });
            });
            await runInShard(
                "user",
                async () => await harness.run(async (ctx: any) => await withCensusDown(ctx, async () => await ctx.runMutation(runShardTick, {}))),
            );

            // The re-arm was lost, and a retry that carries it was left.
            expect(await dueOf("user")).toBeUndefined();
            expect(retries()).toHaveLength(1);
            expect(retries()[0]).toMatchObject({
                args: { dueAt: later + KEEP + 1, shardKey: "user" },
                options: { delayMs: RATE_LIMITS_PENDING_RETRY_MS, shardKey: "user" },
            });

            await harness.run(async (ctx: any) => await ctx.runMutation(retryShardDue, retries()[0]!.args as never));

            expect(await dueOf("user")).toBe(later + KEEP + 1);
        });

        it("leaves a retry for a recorded checkpoint's first wake, which arms the shard for its expiry once it runs", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, shardKey: "user" });
            });
            await runInShard(
                "user",
                async () =>
                    await harness.run(
                        async (ctx: any) =>
                            await withCensusDown(
                                ctx,
                                async () =>
                                    await recordCheckpointEvent(
                                        ctx,
                                        {
                                            event: { id: `ckpt_${"4".padStart(40, "0")}`, kind: "checkpoint", state: "before", status: "recorded" },
                                            messageId: "m4",
                                            session: {
                                                _id: "00000000-0000-4000-8000-000000000002",
                                                deviceId: "00000000-0000-4000-8000-000000000001",
                                                folderId: "f1",
                                                threadId: "00000000-0000-4000-8000-000000000003",
                                                userId: "user",
                                            } as never,
                                            turnId: "t4",
                                        },
                                        NOW,
                                    ),
                            ),
                    ),
            );

            // The checkpoint is stored (the caller did not fail), the wake was not, and a retry carries it.
            expect(await dueOf("user")).toBeUndefined();
            expect(retries()).toHaveLength(1);
            expect(retries()[0]).toMatchObject({ args: { dueAt: NOW + KEEP + 1, shardKey: "user" } });

            await harness.run(async (ctx: any) => await ctx.runMutation(retryShardDue, retries()[0]!.args as never));

            expect(await dueOf("user")).toBe(NOW + KEEP + 1);
        });

        it("makes the retry fail while the census is still down, so the queue delivers it again", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, shardKey: "user" });
            });

            await expect(
                harness.run(
                    async (ctx: any) => await withCensusDown(ctx, async () => await ctx.runMutation(retryShardDue, { dueAt: NOW + 1000, shardKey: "user" })),
                ),
            ).rejects.toThrow("The shard's wake was not written");
        });
    });

    it("keeps a due time saved while the dispatched tick is being sent, after the dispatch's clear", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000, shardKey: "user" });
        });

        await harness.run(async (ctx: any) => {
            ctx.scheduler.runAfter = async () => {
                await noteShardDue({ db: ctx.db }, Date.now() + MERGE_STALL_MS, "user", { rearmPassed: true });

                return "job";
            };

            await ctx.runMutation(dispatchDueShards, {});
        });

        expect(await dueOf("user")).toBe(NOW + MERGE_STALL_MS);
    });

    it("puts a cleared due time back when its tick is not sent, and still dispatches the shards after it", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 120_000, shardKey: "failing" });
            await ctx.db.insert("shardActivity", { lastActiveAt: NOW, nextDueAt: NOW - 60_000, shardKey: "user" });
        });

        const result = await harness.run(async (ctx: any) => {
            ctx.scheduler.runAfter = async (_delay: number, _target: unknown, _args: unknown, options?: { shardKey?: string }) => {
                if (options?.shardKey === "failing") {
                    throw new Error("the scheduler is unreachable");
                }

                return "job";
            };

            return await ctx.runMutation(dispatchDueShards, {});
        });

        // The failed send threw nothing, so the restored due time committed: the next dispatch sends that tick again.
        expect(result).toStrictEqual({ dispatched: 1 });
        expect(await dueOf("failing")).toBe(NOW - 120_000);
        expect(await dueOf("user")).toBeUndefined();
        expect(await dispatchWith(dispatchDueShards)).toStrictEqual([{ path: "lib_shard_housekeeping:runShardTick", shardKey: "failing" }]);
    });

    it("wakes the shard for the next recurring task when another one's schedule was stopped", async () => {
        const task = { attemptCount: 0, createdAt: 1, dependsOn: [], instructions: "Read", maxRepairRounds: 0, recurring: true, title: "News", updatedAt: NOW };

        await runInShard("user", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, shardKey: "user" });
                await ctx.db.insert("tasks", { ...task, cronExpression: "0 9 * * *", status: "todo", userId: "user" });
                await ctx.db.insert("tasks", { ...task, nextRunAt: NOW + 60_000, status: "done", userId: "user", waitAfterRunMinutes: 30 });
                await ctx.runMutation(runShardTick, {});
            });
        });

        expect(await dueOf("user")).toBe(NOW + 60_000);
    });

    it("stops arming the tick once the shard holds no merge record", async () => {
        await runInShard("user", async () => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("shardActivity", { lastActiveAt: NOW, shardKey: "user" });
                await ctx.runMutation(runShardTick, {});
            });
        });

        expect(await dueOf("user")).toBeUndefined();
    });
});
