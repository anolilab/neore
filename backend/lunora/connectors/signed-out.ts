/**
 * The catalogue connectors a person signed in to that cannot be used until they sign in again: status `expired` or `error`.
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

/** For the app: the caller's own connectors that need signing in again. Read after first paint. */
export const listMySignedOutConnectors = authQuery
    .input({})
    .output(v.array(vSignedOutConnector))
    .query(async ({ ctx }) => await signedOutConnectorsOf(ctx, ctx.user.userId));
