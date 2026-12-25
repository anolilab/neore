/**
 * The gateway's side of account erasure: its own rows for the user (their tokens, reservations, usage, render jobs, cached replies, files),
 * erased in pages through its binding-only `/internal/keys/delete-user` route. The deletion workflow is the only caller.
 */
import { parseGatewayErasePage } from "@neore/ai/gateway";
import { v } from "lunorash/server";

import { internalAction } from "../_generated/server";
import { discardBody, postToGateway } from "../lib/gateway-internal";
import { MAX_LENGTH } from "../lib/validators";

/**
 * One page: asks the gateway to erase a bounded page of everything it holds for the user and answers whether more is left. The workflow calls
 * it until `hasMore` is false, so a gateway answer that is not a clean `{ complete, deleted }` throws (a retry), never reads as done. The
 * gateway deletes the user's tokens first, which also ends them.
 */
export const eraseUserGatewayPage = internalAction
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .action(async ({ args, ctx }) => {
        const response = await postToGateway(ctx, "/internal/keys/delete-user", { userId: args.userId });

        if (!response.ok) {
            await discardBody(response);

            throw new Error(`The gateway could not erase a page of the user's data (${String(response.status)})`);
        }

        const answer = parseGatewayErasePage(await response.json().catch(() => null));

        if (answer === undefined) {
            throw new TypeError("The gateway's erase answer is not `{ complete, deleted }`");
        }

        return { hasMore: !answer.complete };
    });
