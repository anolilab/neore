import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "./lib/better-auth-queries";
import { MAX_LENGTH } from "../lib/validators";
import { readApiKeyIdentity } from "../public-api/identity";
import { requestSignIn, requestSignInIsGrant } from "./lib/request-sign-in";
import { resolveActiveMembership } from "./lib/organization-helpers";
import { signInStanding } from "./lib/sign-in-standing";

/**
 * The active organization of a session, for HTTP handlers.
 *
 * `getCurrentUserInternal` only reads the session when it is handed a query
 * context, so from an HTTP action `user.activeOrganization` is always null. This
 * reads the session row directly, with the same membership re-check the cRPC
 * user gets (`resolveActiveMembership`).
 */
export const getActiveOrganizationIdForSession = internalQuery
    .input({ sessionId: v.string(), userId: v.string() })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { sessionId, userId }, ctx }) => {
        const membership = await resolveActiveMembership(ctx, await ctx.db.session.findFirst({ where: { _id: sessionId as Id<"session"> } }), userId);

        return membership?.organizationId ?? null;
    });

/**
 * The same read for a caller whose cap must fail closed (`/chat/start`, the MCP app proxy): `null` when the session
 * cannot be validated (missing, another user's, or expired), so the caller refuses it rather than read it as the
 * personal space. A valid session gives its verified active organization, or `null` for the personal space, which is
 * also what a session still naming an organization its user has left gives, as everywhere else in the app.
 * `impersonating` and `extension` say what the sign-in's text counts as (`lib/sign-in-standing.ts`): `viaGrant` says
 * whether the request's sign-in is an app's grant (`gsid`), whose app must then be one of the owner's own; every caller
 * names it (`requestSignInIsGrant`), so a new one cannot read a grant as a web session by leaving it out.
 */
export const getSessionOrganizationForCap = internalQuery
    // The session id comes from the request's sign-in, so it is bounded like every other id a request carries.
    .input({ sessionId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id), viaGrant: v.boolean() })
    .output(
        v.union(
            v.object({ extension: v.optional(v.literal(true)), impersonating: v.optional(v.boolean()), organizationId: v.union(v.string(), v.null()) }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx }) => await placeSignIn(ctx, args));

/** What {@link placeSignIn} says of a verified sign-in. */
export interface PlacedSignIn {
    extension?: true;
    impersonating?: boolean;
    organizationId: string | null;
}

/**
 * The placement `getSessionOrganizationForCap` answers, over any context that reads the database, so a mutation can place its caller the
 * same way an action or an HTTP route does: `null` when the sign-in cannot be verified as the user's.
 */
export const placeSignIn = async (
    ctx: MutationCtx | QueryCtx,
    { sessionId, userId, viaGrant }: { sessionId: string; userId: string; viaGrant: boolean },
): Promise<PlacedSignIn | null> => {
    // Both reads from the primary: a replica can still hold a session just signed out or a membership just revoked.
    const session = await ctx.db.session.findFirst({ consistency: "primary", where: { _id: sessionId as Id<"session"> } });
    // `ctx.now`, not the wall clock: a query re-run on the same data must give the same answer.
    const standing = signInStanding(session, { now: ctx.now, userId, viaGrant });

    if (!session || standing === null) {
        return null;
    }

    // Set when an admin opened this session to act as the user, for the writes refused to them (a guest note's send,
    // an app's sign-in: `extension-grant-http.ts`), and for a browser extension's grant, whose text is not typed.
    const marks = {
        ...(standing === "impersonated" && { impersonating: true }),
        ...(standing === "extension" && { extension: true as const }),
    };

    if (!session.activeOrganizationId) {
        return { ...marks, organizationId: null };
    }

    // Membership is read directly, not through `resolveActiveMembership`: that helper checks expiry again with the
    // wall clock, so a session expiring between the two checks would read as the personal space and be uncapped.
    // A session that still names an organization its user has left (nothing clears the field on removal) is in the
    // personal space, as `crpc-auth-helpers` reads it: refusing it would lock a removed member out until they switch
    // spaces. A chat filed under that organization is still capped by it (the thread's own organization wins).
    const membership = await getMemberByOrganizationAndUser(ctx, session.activeOrganizationId, userId, "primary");

    return { ...marks, organizationId: membership ? session.activeOrganizationId : null };
};

/** The space a mutation's caller works in, from the request's own sign-in. `unknown`: none the server could confirm, never read as personal. */
export type CallerPlace = { kind: "organization"; organizationId: string } | { kind: "personal" } | { kind: "unknown" };

/**
 * Where the caller of a cRPC mutation works, read from the request's own sign-in (the web app's session or an app's grant: the phone,
 * the desktop app, the browser extension) and not from `ctx.user.activeOrganization`, which reads a grant sign-in as personal.
 * An API key (the public API, the CLI) has no active organization: its caller is personal, as the chats it starts are.
 * A sign-in that names no session, or one that cannot be verified, is `unknown`.
 */
export const callerPlace = async (ctx: MutationCtx | QueryCtx, userId: string): Promise<CallerPlace> => {
    try {
        const identity = await ctx.auth.getIdentity();

        if (readApiKeyIdentity(identity, userId) !== null) {
            return { kind: "personal" };
        }

        const sessionId = requestSignIn(identity);

        if (sessionId === undefined) {
            return { kind: "unknown" };
        }

        const placed = await placeSignIn(ctx, { sessionId, userId, viaGrant: requestSignInIsGrant(identity) });

        if (placed === null) {
            return { kind: "unknown" };
        }

        return placed.organizationId === null ? { kind: "personal" } : { kind: "organization", organizationId: placed.organizationId };
    } catch {
        return { kind: "unknown" };
    }
};
