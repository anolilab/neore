/** The limits steps share by name (`engine.ts` counts them, `limits.ts` bounds them). */
import { LunoraError, v } from "lunorash/server";

import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_POOL_LIMIT, MAX_POOL_NAME_LENGTH, MAX_POOLS } from "./limits";

export const listPools = authQuery
    .input({})
    .output(v.array(v.object({ limit: v.number(), name: v.string() })))
    .query(async ({ ctx }) => {
        const pools = await ctx.db
            .query("workflowPools")
            .withIndex("by_user_and_name", (q) => q.eq("userId", ctx.user.userId))
            .take(MAX_POOLS);

        return pools.map(({ limit, name }) => {
            return { limit, name };
        });
    });

/** Makes a shared limit, or changes the one of that name. A lower limit does not stop steps that already run. */
export const setPool = authMutation
    .use(rateLimit("projects/update"))
    .input({
        limit: v.number().check((limit) => Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_POOL_LIMIT, {
            message: `The limit must be a whole number from 1 to ${String(MAX_POOL_LIMIT)}`,
        }),
        name: v.string().max(MAX_POOL_NAME_LENGTH),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const name = args.name.trim();

        if (name === "") {
            throw new LunoraError("BAD_REQUEST", "The limit needs a name");
        }

        const pools = await ctx.db
            .query("workflowPools")
            .withIndex("by_user_and_name", (q) => q.eq("userId", userId))
            .take(MAX_POOLS);
        const existing = pools.find((pool) => pool.name === name);

        if (existing) {
            await ctx.db.patch("workflowPools", existing._id, { limit: args.limit });
        } else if (pools.length >= MAX_POOLS) {
            throw new LunoraError("BAD_REQUEST", `You can have at most ${String(MAX_POOLS)} shared limits`);
        } else {
            await ctx.db.insert("workflowPools", { limit: args.limit, name, userId });
        }

        return null;
    });

/** Removes a shared limit. Steps that still name it then run one at a time. */
export const deletePool = authMutation
    .use(rateLimit("projects/update"))
    .input({ name: v.string().max(MAX_POOL_NAME_LENGTH) })
    .output(v.null())
    .mutation(async ({ args: { name }, ctx }) => {
        const pool = await ctx.db
            .query("workflowPools")
            .withIndex("by_user_and_name", (q) => q.eq("userId", ctx.user.userId).eq("name", name))
            .first();

        if (pool) {
            await ctx.db.delete("workflowPools", pool._id);
        }

        return null;
    });
