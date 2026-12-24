/** The write behind `connectHost` (`host-connections.ts`), which has already tried the token on the host and encrypted it. */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { vConnectedHostKind } from "./validators";

export const MAX_HOST_CONNECTIONS = 10;

/** One row per server: a second token for the same server replaces the first. `saved` is false at the limit. */
export const saveHostConnection = internalMutation
    .input({
        basePath: v.string().max(MAX_LENGTH.url),
        encryptedToken: v.string(),
        expiresAt: v.union(v.number(), v.null()),
        kind: vConnectedHostKind,
        login: v.string(),
        origin: v.string().max(MAX_LENGTH.url),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ saved: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const rows = await ctx.db
            .query("sourceControlConnections")
            .withIndex("by_user_and_host", (q) => q.eq("userId", args.userId))
            .take(MAX_HOST_CONNECTIONS);
        const existing = rows.find((row) => row.origin === args.origin && row.basePath === args.basePath);

        if (existing) {
            await ctx.db.patch("sourceControlConnections", existing._id, {
                encryptedToken: args.encryptedToken,
                expiresAt: args.expiresAt,
                kind: args.kind,
                login: args.login,
                updatedAt: ctx.now,
            });

            return { saved: true };
        }

        if (rows.length >= MAX_HOST_CONNECTIONS) {
            return { saved: false };
        }

        await ctx.db.insert("sourceControlConnections", { ...args, createdAt: ctx.now, updatedAt: ctx.now });

        return { saved: true };
    });
