/**
 * Leaves the note about a connector that needs signing in again on the reply the run wrote (`agent/connector-state-shape.ts`).
 * Internal, so only the run's own end-of-run work can write one; the chat shows it as a card with a sign-in button.
 */
import { v } from "lunorash/server";

import { internalMutation } from "../_generated/server";
import { MAX_CONNECTOR_STATES, readConnectorStates, withConnectorStates } from "../agent/connector-state-shape";
import { patchMessage } from "../agent/table-writes";

export const recordConnectorState = internalMutation
    .input({
        // The name of an own server is the person's: kept out of the request log.
        connectors: v.sensitive(
            v.array(
                v.object({
                    kind: v.union(v.literal("error"), v.literal("signed_out")),
                    name: v.string(),
                    slug: v.string(),
                    source: v.optional(v.literal("server")),
                }),
            ),
        ),
        messageId: v.id("messages"),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args: { connectors, messageId, userId }, ctx }) => {
        const doc = await ctx.db.get("messages", messageId);

        // The run's own reply only: another person's row, or a row that is not a reply, is left alone. A note already there stays (a repeated job).
        if (
            !doc ||
            doc.userId !== userId ||
            (doc.message as { role?: string } | undefined)?.role !== "assistant" ||
            readConnectorStates(doc.providerMetadata).length > 0
        ) {
            return null;
        }

        const parts = connectors.slice(0, MAX_CONNECTOR_STATES);

        await patchMessage(ctx.db, messageId, { providerMetadata: withConnectorStates(doc.providerMetadata, parts) as never });

        return null;
    });
