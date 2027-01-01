/**
 * The profile and flags of an identity, for contexts that cannot read the database
 * directly.
 *
 * `getAuthUserIdentity` (`auth/session.ts`) reads the `user` row with
 * `context.db.get`, which only a query or mutation has. HTTP actions and actions
 * carry `auth` but no `db`, so `getCurrentUserInternal` resolves the user id from
 * `context.auth` and the rest through this query. Reaching it through
 * `getAuthUserIdentity` threw "Cannot read properties of undefined (reading
 * 'get')" inside `/chat/start`, which answered every chat message with 401.
 *
 * The profile and the flags (`getUserAuthFlagsQuery`) come from ONE read of the `user` row, with the session read beside it.
 * The caller supplies a user id it already authenticated, and the id of the sign-in's own session (never an app grant's):
 * this is internal and trusts both.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import { getUser } from "./lib/better-auth-queries";
import { userAuthFlagsOf } from "./lib/user-auth-flags";

export const getUserIdentityForHttp = internalQuery
    .input({ sessionId: v.optional(v.string()), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({
                email: v.string(),
                image: v.optional(v.string()),
                isAnonymous: v.boolean(),
                name: v.optional(v.string()),
                plan: v.union(v.literal("premium"), v.null()),
                role: v.union(v.string(), v.null()),
            }),
        ),
    )
    .query(async ({ args: { sessionId, userId }, ctx }) => {
        const [user, session] = await Promise.all([
            getUser(ctx, userId),
            sessionId ? ctx.db.session.findFirst({ where: { _id: sessionId as Id<"session"> } }) : null,
        ]);

        if (!user) {
            return null;
        }

        return {
            email: user.email,
            ...(user.image && { image: user.image }),
            ...(user.name && { name: user.name }),
            ...(await userAuthFlagsOf(ctx, user, session, userId)),
        };
    });
