/**
 * What the chat's card needs to show a paused call as a sign-in request (`toolApprovalRuns.connectorSignIn` or `serverSignIn`, written by
 * the run that paused, `chat/lib/connector-sign-in-pause.ts`): the name of the connector or of the person's own MCP server, whether it
 * reads as signed in again yet, and how the request stands.
 *
 * A read for the thread's owner only, of their own request and their own connector's state. It carries the name, the slug and two
 * plain words, never a token, an address or a provider's error text, and `signedIn` is the same test the answer applies
 * (`isConnectorSignedIn`, `isOwnServerSignedIn`), so a card that says "signed in" is one the answer will accept. An answered or closed request is still
 * answered here, until the run's next step replaces the card: the card then keeps saying what happened instead of becoming a plain
 * approval again.
 */
import { v } from "lunorash/server";

import { cleanConnectorName } from "../agent/connector-state-shape";
import { isConnectorSignedIn, isOwnServerSignedIn } from "../connectors/signed-out";
import { authQuery } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { signInTargetOf } from "./lib/connector-sign-in-pause";
import { isToolApprovalRunExpired } from "./lib/tool-approval-cleanup";
import { APPROVAL_ABANDONED_BY } from "./lib/tool-approval-claim";

export const getConnectorSignInRequest = authQuery
    .input({ approvalId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.union(
            v.object({
                name: v.string(),
                signedIn: v.boolean(),
                // The connector's catalogue slug, or the name the server is saved under.
                slug: v.string(),
                source: v.union(v.literal("connector"), v.literal("server")),
                // `open`: waiting for the person. `continued` / `declined`: they answered. `closed`: nothing waits on it any more.
                state: v.union(v.literal("open"), v.literal("continued"), v.literal("declined"), v.literal("closed")),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { approvalId, threadId }, ctx }) => {
        const { userId } = ctx.user;
        const run = await ctx.db
            .query("toolApprovalRuns")
            .withIndex("by_approvalId", (q) => q.eq("approvalId", approvalId))
            .first();

        // One answer for "missing", "not yours" and "not a sign-in request": the card is then the plain approval.
        const target = run ? signInTargetOf(run) : undefined;

        if (!run || !target || run.threadId !== threadId || run.userId !== userId) {
            return null;
        }

        const thread = await ctx.db.get("threads", threadId);

        if (!thread || thread.deleted || thread.userId !== userId) {
            return null;
        }

        let state: "closed" | "continued" | "declined" | "open" = "open";

        if (run.status === "approved") {
            state = "continued";
        } else if (run.status === "denied") {
            state = run.resolvedBy === APPROVAL_ABANDONED_BY ? "closed" : "declined";
        } else if (isToolApprovalRunExpired(run, Date.now())) {
            state = "closed";
        }

        if (target.source === "server") {
            // A server removed or renamed meanwhile reads as signed out, so the card still offers to go on without it.
            return {
                name: cleanConnectorName(target.name),
                signedIn: await isOwnServerSignedIn(ctx, userId, target.name),
                slug: target.name,
                source: target.source,
                state,
            };
        }

        const definition = await ctx.db.connectorDefinitions.findFirst({ where: { slug: target.slug } });

        if (!definition) {
            return null;
        }

        return {
            name: cleanConnectorName(definition.name),
            signedIn: await isConnectorSignedIn(ctx, userId, target.slug),
            slug: target.slug,
            source: target.source,
            state,
        };
    });
