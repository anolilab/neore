/** How a web sign-in was proved, for the app's grant it approves: the grant's session inherits it (`auth/extension-grant.ts`). */
import { v } from "lunorash/server";

import { internalQuery } from "../_generated/server";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed } from "./access-rows";

export const getSessionProof = internalQuery
    .input({ sessionId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.object({
            authenticatedAt: v.optional(v.number()),
            secondFactorAt: v.optional(v.number()),
            secondFactorKind: v.optional(v.string()),
            signInMethod: v.optional(v.string()),
            ssoOrganizationId: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const session = await ctx.db.session.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("session", args.sessionId) } });

        if (session?.userId !== args.userId) {
            return {};
        }

        return {
            // An older session has no time of its own: its row's start is when it was made.
            authenticatedAt: session.authenticatedAt ?? session.createdAt,
            ...(session.secondFactorAt !== undefined && { secondFactorAt: session.secondFactorAt }),
            ...(session.secondFactorKind !== undefined && { secondFactorKind: session.secondFactorKind }),
            ...(session.signInMethod !== undefined && { signInMethod: session.signInMethod }),
            ...(session.ssoOrganizationId !== undefined && { ssoOrganizationId: session.ssoOrganizationId }),
        };
    });

/** {@link isAccountClosed} for a run, which reads no database itself. */
export const isAccountClosedQuery = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { userId }, ctx }) => await isAccountClosed(ctx, userId));
