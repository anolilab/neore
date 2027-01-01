/**
 * Develop mode, the review queue: the pull requests a person put back for a while (`reviewQueueSkips`), and the facts the queue is
 * ordered by, read from the host for a whole section in one call. Nothing here is stored except the skips.
 */
import { v } from "lunorash/server";

import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { offered, requireCapability } from "./capability-gate";
import { hostOriginOf } from "./host-drivers";
import { openHost } from "./open-host";
import { readFromHost } from "./read-host";
import { vFailed, vQueueFact } from "./validators";

/** The longest a pull request may be put back, and the most a person keeps. */
export const MAX_SKIP_MS = 48 * 60 * 60 * 1000;
export const MAX_SKIPS = 200;

const vRef = { number: v.number(), repository: v.string().max(MAX_LENGTH.short) };

/** The same address as the findings use: the hosts read it in any case. */
const storedRepo = (repo: string): string => repo.toLowerCase();

/** What a skip may run to: not before now, not after the ceiling. */
export const clampSkip = (until: number, now: number): number => Math.min(Math.max(Number.isFinite(until) ? until : now, now), now + MAX_SKIP_MS);

export const getSkips = authQuery
    .input({})
    .output(v.array(v.object({ number: v.number(), repository: v.string(), until: v.number() })))
    .query(async ({ ctx }) => {
        const rows = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", ctx.user.userId))
            .take(MAX_SKIPS + 1);

        return rows
            .filter((row) => row.until > ctx.now)
            .map(({ number, repository, until }) => {
                return { number, repository, until };
            });
    });

export const skipPullRequest = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input({ ...vRef, until: v.number() })
    .output(v.object({ status: v.literal("ok") }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const hostOrigin = hostOriginOf(args.repository);
        const repo = storedRepo(args.repository);
        const until = clampSkip(args.until, ctx.now);
        const rows = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_user_and_pull", (q) => q.eq("userId", userId))
            .take(MAX_SKIPS + 1);
        const same = rows.find((row) => row.hostOrigin === hostOrigin && row.repository === repo && row.number === args.number);

        if (same !== undefined) {
            await ctx.db.patch("reviewQueueSkips", same._id, { until });

            return { status: "ok" as const };
        }

        // A person keeps at most MAX_SKIPS: the ones that ended go first, then the ones that end soonest.
        const room = MAX_SKIPS - 1;

        if (rows.length > room) {
            const drop = rows.toSorted((a, b) => a.until - b.until).slice(0, rows.length - room);

            await Promise.all(drop.map((row) => ctx.db.delete("reviewQueueSkips", row._id)));
        }

        await ctx.db.insert("reviewQueueSkips", { hostOrigin, number: args.number, repository: repo, until, userId });

        return { status: "ok" as const };
    });

export const unskipPullRequest = authMutation
    .use(rateLimit("sourceControl/draft"))
    .input(vRef)
    .output(v.object({ status: v.literal("ok") }))
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db
            .query("reviewQueueSkips")
            .withIndex("by_user_and_pull", (q) =>
                q
                    .eq("userId", ctx.user.userId)
                    .eq("hostOrigin", hostOriginOf(args.repository))
                    .eq("repository", storedRepo(args.repository))
                    .eq("number", args.number),
            )
            .first();

        if (row !== null) {
            await ctx.db.delete("reviewQueueSkips", row._id);
        }

        return { status: "ok" as const };
    });

/** What the queue orders the first 50 pull requests of a section by: one host call. */
export const getQueueFacts = authAction
    .use(rateLimit("sourceControl/read"))
    .input({ host: v.optional(v.string().max(MAX_LENGTH.short)), section: v.union(v.literal("mine"), v.literal("needsMyReview")) })
    .output(v.union(v.object({ facts: v.array(vQueueFact), status: v.literal("ok") }), vFailed))
    .action(async ({ args, ctx }) => {
        const { driver, readToken } = await openHost(ctx, ctx.user.userId, args.host);

        requireCapability(driver, "inbox.reasons");

        const read = offered(driver.listQueueFacts);
        const token = await readToken();
        const outcome = await readFromHost(driver, token, async (request) => {
            return { facts: await read(request, args.section) };
        });

        ctx.log.event("source_control.get_queue_facts", { status: outcome.status });

        return outcome;
    });
