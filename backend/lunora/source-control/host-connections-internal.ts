/** The write behind `connectHost` (`host-connections.ts`), which has already tried the token on the host and encrypted it. */
import { v } from "lunorash/server";

import { internalMutation, internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_HOST_CONNECTIONS, serverOf, serversOf } from "./host-drivers";
import { vConnectedHostKind } from "./validators";

/** The connection an address is on, with its token still encrypted: for the action that reaches the host (`open-host.ts`). */
export const findHostConnection = internalQuery
    .input({ address: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.object({ basePath: v.string(), encryptedToken: v.string(), kind: vConnectedHostKind, origin: v.string() }), v.null()))
    .query(async ({ args, ctx }) => {
        const server = serverOf(await serversOf(ctx, args.userId), args.address);

        return server ? { basePath: server.basePath, encryptedToken: server.encryptedToken, kind: server.kind, origin: server.origin } : null;
    });

/** The servers a person connected, without their tokens. */
export const listServers = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.object({ basePath: v.string(), kind: vConnectedHostKind, origin: v.string() })))
    .query(async ({ args, ctx }) => {
        const servers = await serversOf(ctx, args.userId);

        return servers.map(({ basePath, kind, origin }) => {
            return { basePath, kind, origin };
        });
    });

/** One row per server: a second token for the same server replaces the first. `saved` is false at the limit. */
export const saveHostConnection = internalMutation
    .input({
        basePath: v.string().max(MAX_LENGTH.url),
        // repo-rule-disable-next-line unmasked-token-argument -- the token is already encrypted here; the request log then holds what the table holds
        encryptedToken: v.string(),
        expiresAt: v.union(v.number(), v.null()),
        kind: vConnectedHostKind,
        login: v.string(),
        origin: v.string().max(MAX_LENGTH.url),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ saved: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const rows = await serversOf(ctx, args.userId);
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
