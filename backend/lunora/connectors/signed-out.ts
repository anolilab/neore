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

/** More than a person has signed in to; bounds the read and the card. */
const MAX_SIGNED_OUT = 20;

const vSignedOutConnector = v.object({
    kind: v.union(v.literal("error"), v.literal("signed_out")),
    name: v.string(),
    slug: v.string(),
});

const signedOutConnectorsOf = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<ConnectorStatePart[]> => {
    const rows = await ctx.db
        .query("userConnectors")
        .withIndex("by_user_and_definition", (q) => q.eq("userId", userId))
        .collect();
    const now = Date.now();
    // `error` is a failed attempt a run retries, and its token may well still work: it needs the person only once the token is past
    // its end. `expired` is the provider's refusal, or an access token with no refresh token behind it.
    const unusable = rows.filter(
        (row) => row.status === "expired" || (row.status === "error" && row.tokenExpiresAt !== undefined && row.tokenExpiresAt <= now),
    );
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
