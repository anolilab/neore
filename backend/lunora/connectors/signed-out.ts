/**
 * The catalogue connectors a person signed in to, and their own MCP servers, that cannot be used until they sign in again: status `expired` or `error`.
 * Read by the chat run (which tells the model and leaves a note on the reply) and by the app (a card above the composer).
 * Names and slugs only: no token, no provider error text, no `lastError`.
 */
import { v } from "lunorash/server";

import type { QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import type { ConnectorStatePart } from "../agent/connector-state-shape";
import { cleanConnectorName } from "../agent/connector-state-shape";
import { authQuery } from "../lib/crpc";
import { needsSignInAgain } from "./lib/grant-status";

/** More than a person has signed in to; bounds the read and the card. */
const MAX_SIGNED_OUT = 20;

const vSignedOutConnector = v.object({
    kind: v.union(v.literal("error"), v.literal("signed_out")),
    name: v.string(),
    slug: v.string(),
    source: v.optional(v.literal("server")),
});

/**
 * Whether the catalogue connector `slug` is signed in for `userId` right now: a grant that does not need the person
 * (`needsSignInAgain`, the pause's own test) and is not disconnected. Read where a sign-in request is answered, so the run is never
 * resumed past a connector that still needs the person, nor held for one the pause itself would not have stopped on.
 */
export const isConnectorSignedIn = async (ctx: Pick<QueryCtx, "db">, userId: string, slug: string): Promise<boolean> => {
    const definition = await ctx.db.connectorDefinitions.findFirst({ where: { slug } });

    if (!definition) {
        return false;
    }

    const row = await ctx.db
        .query("userConnectors")
        .withIndex("by_user_and_definition", (q) => q.eq("userId", userId).eq("connectorDefinitionId", definition._id))
        .first();

    return row !== null && row.status !== "disconnected" && !needsSignInAgain(row, Date.now());
};

/**
 * The person's own MCP servers with the grant each is signed in with. A grant counts for the server saved under its name at its address,
 * as a run uses it (`withMcpServerGrants`): one left from an address the server had before says nothing about it. Two servers under one
 * name are left out, since a name cannot say which is meant.
 */
const ownServerGrants = async (ctx: Pick<QueryCtx, "db">, userId: string) => {
    const [preferences, grants] = await Promise.all([
        ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .first(),
        ctx.db
            .query("mcpServerGrants")
            .withIndex("by_user_and_server", (q) => q.eq("userId", userId))
            .collect(),
    ]);
    const servers = preferences?.mcpServers ?? [];

    return servers.flatMap((server) => {
        const grant = grants.find((candidate) => candidate.serverName === server.name && candidate.serverUrl === server.url);

        return grant && grant.status !== "disconnected" && servers.filter(({ name }) => name === server.name).length === 1 ? [{ grant, server }] : [];
    });
};

/** The same as for a connector (`isConnectorSignedIn`), for one of the person's own servers, by the name it is saved under. */
export const isOwnServerSignedIn = async (ctx: Pick<QueryCtx, "db">, userId: string, name: string): Promise<boolean> => {
    const own = await ownServerGrants(ctx, userId);
    const found = own.find(({ server }) => server.name === name);

    return found !== undefined && !needsSignInAgain(found.grant, Date.now());
};

const signedOutServersOf = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<ConnectorStatePart[]> => {
    const now = Date.now();
    const found = await ownServerGrants(ctx, userId);

    return found
        .filter(({ grant, server }) => server.enabled && needsSignInAgain(grant, now))
        .map(({ grant, server }): ConnectorStatePart => {
            return { kind: grant.status === "expired" ? "signed_out" : "error", name: cleanConnectorName(server.name), slug: server.name, source: "server" };
        })
        .toSorted((a, b) => a.slug.localeCompare(b.slug))
        .slice(0, MAX_SIGNED_OUT);
};

const signedOutConnectorsOf = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<ConnectorStatePart[]> => {
    const rows = await ctx.db
        .query("userConnectors")
        .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
        .collect();
    const now = Date.now();
    const unusable = rows.filter((row) => needsSignInAgain(row, now));
    const found = await Promise.all(
        unusable.map(async (row): Promise<ConnectorStatePart | null> => {
            const definition = await ctx.db.connectorDefinitions.findFirst({ where: { _id: row.connectorDefinitionId } });

            // A connector signed in to by OAuth only: the card's button starts that flow.
            if (!definition || definition.status === "deprecated" || !definition.requiresOAuth) {
                return null;
            }

            return { kind: row.status === "expired" ? "signed_out" : "error", name: cleanConnectorName(definition.name), slug: definition.slug };
        }),
    );

    return found
        .filter((part) => part !== null)
        .toSorted((a, b) => a.slug.localeCompare(b.slug))
        .slice(0, MAX_SIGNED_OUT);
};

/** For the chat run: the connectors of `userId` that need signing in again. */
export const listSignedOutConnectors = internalQuery
    .input({ userId: v.string() })
    .output(v.array(vSignedOutConnector))
    .query(async ({ args: { userId }, ctx }) => await signedOutConnectorsOf(ctx, userId));

/** For the chat run: the servers `userId` added themselves that need signing in again. */
export const listSignedOutServers = internalQuery
    .input({ userId: v.string() })
    .output(v.array(vSignedOutConnector))
    .query(async ({ args: { userId }, ctx }) => await signedOutServersOf(ctx, userId));

/** For the app: the caller's own connectors and servers that need signing in again. Read after first paint. */
export const listMySignedOutConnectors = authQuery
    .input({})
    .output(v.array(vSignedOutConnector))
    .query(async ({ ctx }) => {
        const [connectors, servers] = await Promise.all([signedOutConnectorsOf(ctx, ctx.user.userId), signedOutServersOf(ctx, ctx.user.userId)]);

        return [...connectors, ...servers];
    });
