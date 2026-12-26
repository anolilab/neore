/**
 * The directory's users, and what a change of one does. All on the root shard, one at a time, so two calls of a directory never decide over
 * the same person at once.
 *
 * A user here is not an account. An ACTIVE one means the person may join (`auth/domain-join.ts`, `auth/domain-membership.ts`): their account and
 * membership begin with their own first sign-in, never without their doing. Making one INACTIVE, or deleting it, closes the access of the
 * account behind it, if that account is a member: the membership ends, and with it every sign-in, key and paired computer
 * (`auth/account-access.ts`). An account that never joined is not the organization's, so nothing here touches it.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { allowAddress, closeMembership, findMembership, hasRoomFor, isOnlyOwner, reopenMembership } from "../auth/account-access";
import { hasTeamPlan } from "../billing/team-plan";
import { createRatelimit } from "../lib/rate-limiter";
import { applyLimit } from "../lib/rate-limiter-mutations";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_SYSTEM_ACTOR } from "../organization-security/audit-kinds";
import { recordAuditEvent } from "../organization-security/audit-record";
import { domainOfEmail } from "../organization-security/domain-name";
import { addressKey } from "./address";

/** Users one organization's directory may hold here. Far above the members it can have; a directory often sends more people than sign in. */
export const MAX_SCIM_USERS = 1000;

const vOrganizationId = v.string().max(MAX_LENGTH.id);

const vUserInput = v.object({
    active: v.boolean(),
    address: v.string().max(320),
    displayName: v.optional(v.string().max(200)),
    externalId: v.optional(v.string().max(200)),
    userName: v.string().max(320),
});

const vUserRow = v.object({
    active: v.boolean(),
    address: v.string(),
    createdAt: v.number(),
    displayName: v.optional(v.string()),
    externalId: v.optional(v.string()),
    id: v.string(),
    updatedAt: v.number(),
    userName: v.string(),
});

/**
 * Why a change was not made: another user has the name or address, the directory was disconnected, the domain is not the organization's, no
 * room for the user or for the member, the user is gone or was changed meanwhile, or it is the organization's only owner.
 */
const vRefusal = v.union(
    v.literal("changed"),
    v.literal("conflict"),
    v.literal("disconnected"),
    v.literal("domain"),
    v.literal("full"),
    v.literal("gone"),
    v.literal("members_full"),
    v.literal("only_owner"),
);

/** The connection a request came through, as {@link authenticate} answered it. */
const vConnection = v.object({ connectedAt: v.number(), organizationId: vOrganizationId });

interface Connection {
    connectedAt: number;
    organizationId: string;
}

const vOutcome = v.union(v.object({ user: vUserRow }), v.object({ refusal: vRefusal }));

type Row = Doc<"scimUsers">;

const viewOf = (row: Row) => {
    return {
        active: row.active,
        address: row.address,
        createdAt: row.createdAt,
        id: row._id as string,
        updatedAt: row.updatedAt,
        userName: row.userName,
        ...(row.displayName !== undefined && { displayName: row.displayName }),
        ...(row.externalId !== undefined && { externalId: row.externalId }),
    };
};

/** How often the token's last use is written. */
const LAST_USED_STEP_MS = 60 * 60 * 1000;

/** Failed tokens per caller: a full count refuses before the database is asked, and only a failure is counted. */
const ATTEMPT_LIMIT = "scim/attempt:free";

/**
 * The organization a token speaks for. Found by its hash alone: the token itself is stored nowhere. `caller` is where the request came from:
 * directories share addresses, so a token that is valid never counts against the others there.
 */
export const authenticate = internalMutation
    .input({ caller: v.string().max(MAX_LENGTH.id), tokenHash: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.object({ connection: vConnection }), v.object({ refusal: v.union(v.literal("limited"), v.literal("unknown")) })))
    .mutation(async ({ args: { caller, tokenHash }, ctx }) => {
        const { remaining } = await createRatelimit(ATTEMPT_LIMIT, ctx.db).getRemaining(caller);

        if (remaining < 1) {
            return { refusal: "limited" as const };
        }

        const token = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { tokenHash } });

        const organization =
            token && (await ctx.db.organization.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("organization", token.organizationId) } }));

        if (!token || !organization) {
            await applyLimit(ctx, { identifier: caller, key: ATTEMPT_LIMIT });

            return { refusal: "unknown" as const };
        }

        if (ctx.now - (token.lastUsedAt ?? 0) > LAST_USED_STEP_MS) {
            await ctx.db.patch("scimTokens", token._id, { lastUsedAt: ctx.now });
        }

        return { connection: { connectedAt: token.connectedAt, organizationId: token.organizationId } };
    });

/** Asked again by every change: one that was on its way while an owner disconnected the directory must close nobody any more. */
const isConnected = async (ctx: Pick<MutationCtx, "db">, { connectedAt, organizationId }: Connection): Promise<boolean> =>
    (await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { connectedAt, organizationId } })) !== null;

/** Later than any change before it, also within one millisecond: what tells a change that the user is not the one it read. */
const changedAt = (ctx: Pick<MutationCtx, "now">, row: Pick<Row, "updatedAt">): number => Math.max(ctx.now, row.updatedAt + 1);

const isOwnDomain = async (ctx: Pick<MutationCtx, "db">, organizationId: string, domain: string | undefined): Promise<boolean> =>
    domain !== undefined &&
    (await ctx.db.organizationDomains.findFirst({ consistency: "primary", where: { organizationId, verifiedDomain: domain } })) !== null;

type Person = Partial<Pick<Row, "active" | "userId">> & Pick<Row, "address" | "organizationId">;

/**
 * The member the row stands for, or `null`. A member of now, found by the address: somebody who left the organization, or was never in it, is
 * not its directory's to close. Nor is an administrator of the installation. A row that keeps an account closed stands for that account and
 * no other, whatever address it has by now.
 */
const memberOf = async (ctx: MutationCtx, row: Person): Promise<{ email: string; userId: string } | null> => {
    const closed = row.active === false ? row.userId : undefined;
    const user = await ctx.db.user.findFirst({
        consistency: "primary",
        // `emailCanonical` is missing on accounts from before the column.
        where: closed === undefined ? { OR: [{ emailCanonical: row.address }, { email: row.address }] } : { _id: ctx.db.asId("user", closed) },
    });

    if (!user || user.role === "admin" || (await findMembership(ctx, row.organizationId, user._id as string)) === null) {
        return null;
    }

    return { email: user.email, userId: user._id as string };
};

/** Why the access of this address cannot be closed: it is the organization's only owner's. */
const closingRefusal = async (ctx: MutationCtx, row: Person): Promise<"only_owner" | undefined> => {
    const member = await memberOf(ctx, row);

    return member && (await isOnlyOwner(ctx, row.organizationId, member.userId)) ? "only_owner" : undefined;
};

/** Why the access of the account the row keeps closed cannot be opened: the organization has all the members it can have. */
const openingRefusal = async (ctx: MutationCtx, { active, organizationId, userId }: Person): Promise<"members_full" | undefined> =>
    active === false && userId !== undefined && !(await hasRoomFor(ctx, organizationId, userId)) ? "members_full" : undefined;

/** Closes: the row first, because it is what the access check reads. Said again of somebody who is still a member, it finishes what stopped halfway. */
const closeAccess = async (ctx: MutationCtx, row: Row): Promise<"only_owner" | undefined> => {
    const refusal = await closingRefusal(ctx, row);

    if (refusal) {
        return refusal;
    }

    const member = await memberOf(ctx, row);

    if (row.active || member) {
        await ctx.db.patch("scimUsers", row._id, { active: false, updatedAt: changedAt(ctx, row), ...(member && { userId: member.userId }) });
    }

    if (member) {
        await closeMembership(ctx, { ...member, organizationId: row.organizationId });
        await recordAuditEvent(ctx, row.organizationId, { actorId: AUDIT_SYSTEM_ACTOR, kind: "scim.access_closed", subjectId: member.userId });
    }

    return undefined;
};

/**
 * Opens again: the row and the account always open, because the row closes the person's whole account, their personal space included. Whoever was
 * closed is a member once more only while the organization may take people (`billing/team-plan.ts`); the row lets go of the account, so a later
 * closing asks again whose it is.
 */
const openAccess = async (ctx: MutationCtx, row: Row): Promise<"members_full" | undefined> => {
    if (row.active) {
        return undefined;
    }

    const takesPeople = await hasTeamPlan(ctx, row.organizationId);
    const refusal = takesPeople ? await openingRefusal(ctx, row) : undefined;

    if (refusal) {
        return refusal;
    }

    await allowAddress(ctx, row.organizationId, row.address);

    const user = row.userId === undefined ? null : await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", row.userId) } });

    if (user) {
        const userId = user._id as string;

        if (takesPeople) {
            await reopenMembership(ctx, { email: user.email, organizationId: row.organizationId, userId });
        }

        await recordAuditEvent(ctx, row.organizationId, { actorId: AUDIT_SYSTEM_ACTOR, kind: "scim.access_restored", subjectId: userId });
    }

    // Last: until here the account stays closed, so a call that stops halfway is made again.
    await ctx.db.patch("scimUsers", row._id, { active: true, updatedAt: changedAt(ctx, row), userId: null as never });

    return undefined;
};

const applyAccess = async (ctx: MutationCtx, row: Row, isActive: boolean): Promise<"members_full" | "only_owner" | undefined> =>
    await (isActive ? openAccess(ctx, row) : closeAccess(ctx, row));

/** Whether another user of the directory has this address or this name. A deleted one keeps its address: the same person comes back to it. */
const isTaken = async (ctx: MutationCtx, organizationId: string, user: { address: string; userNameKey: string }, own?: Row["_id"]): Promise<boolean> => {
    const { page } = await ctx.db.scimUsers.findMany({
        consistency: "primary",
        limit: 3,
        where: { OR: [{ address: user.address }, { userNameKey: user.userNameKey }], organizationId },
    });

    return page.some((row) => row._id !== own);
};

const findRow = async (ctx: Pick<QueryCtx, "db">, organizationId: string, id: string): Promise<Row | null> => {
    const row = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("scimUsers", id), organizationId } });

    return row?.deletedAt === undefined ? row : null;
};

const readAgain = async (ctx: MutationCtx, row: Row) => {
    const current = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { _id: row._id } });

    return { user: viewOf(current ?? row) };
};

/** A directory's new user, or one it deleted before and sends again: that person's row is taken up where it was. */
export const createUser = internalMutation
    .input({ connection: vConnection, user: vUserInput })
    .output(vOutcome)
    .mutation(async ({ args: { connection, user }, ctx }) => {
        const { organizationId } = connection;
        const { active } = user;

        if (!(await isConnected(ctx, connection))) {
            return { refusal: "disconnected" as const };
        }

        const domain = domainOfEmail(user.address);

        if (domain === undefined || !(await isOwnDomain(ctx, organizationId, domain))) {
            return { refusal: "domain" as const };
        }

        const address = addressKey(user.address);
        const usernameKey = user.userName.toLowerCase();
        const known = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { address, organizationId } });

        if ((known && known.deletedAt === undefined) || (await isTaken(ctx, organizationId, { address, userNameKey: usernameKey }, known?._id))) {
            return { refusal: "conflict" as const };
        }

        // Asked before anything is written: a user refused halfway would be in the way of the next try. Without Team nobody is added, so no room is needed.
        const refusal = active
            ? known && (await hasTeamPlan(ctx, organizationId)) && (await openingRefusal(ctx, known))
            : await closingRefusal(ctx, known ?? { address, organizationId });

        if (refusal) {
            return { refusal };
        }

        // The deleted ones are no part of it: they only keep accounts closed.
        if ((await ctx.db.scimUsers.count({ deletedAt: { isNull: true }, organizationId })) >= MAX_SCIM_USERS) {
            return { refusal: "full" as const };
        }

        await (known
            ? ctx.db.patch("scimUsers", known._id, {
                  address,
                  deletedAt: null as never,
                  displayName: user.displayName ?? (null as never),
                  domain,
                  externalId: user.externalId ?? (null as never),
                  updatedAt: changedAt(ctx, known),
                  userName: user.userName,
                  userNameKey: usernameKey,
              })
            : // Active as it is written, so that an inactive one goes through the same change as any other.
              ctx.db.insert("scimUsers", {
                  active: true,
                  address,
                  createdAt: ctx.now,
                  domain,
                  organizationId,
                  updatedAt: ctx.now,
                  userName: user.userName,
                  userNameKey: usernameKey,
                  ...(user.displayName !== undefined && { displayName: user.displayName }),
                  ...(user.externalId !== undefined && { externalId: user.externalId }),
              }));

        const row = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { address, organizationId } });

        if (!row) {
            return { refusal: "gone" as const };
        }

        // Also one an owner removed before: that the directory sends them now is the later word.
        if (active) {
            await allowAddress(ctx, organizationId, address);
        }

        await applyAccess(ctx, row, active);

        return await readAgain(ctx, row);
    });

/** What PUT and PATCH end in: the whole user as it is to be, made from the one of `readAt`. */
export const saveUser = internalMutation
    .input({ connection: vConnection, id: v.string().max(MAX_LENGTH.id), readAt: v.number(), user: vUserInput })
    .output(vOutcome)
    .mutation(async ({ args: { connection, id, readAt, user }, ctx }) => {
        const { organizationId } = connection;

        if (!(await isConnected(ctx, connection))) {
            return { refusal: "disconnected" as const };
        }

        const row = await findRow(ctx, organizationId, id);

        if (!row) {
            return { refusal: "gone" as const };
        }

        // What it does not say it took from what it read: a closing since then would be undone by a change of the name.
        if (row.updatedAt !== readAt) {
            return { refusal: "changed" as const };
        }

        const address = addressKey(user.address);
        const domain = domainOfEmail(user.address);

        // Another address is another mailbox: it has to be the organization's as well. The one it has may outlive its domain, so that access can still be closed.
        if (domain === undefined || (address !== row.address && !(await isOwnDomain(ctx, organizationId, domain)))) {
            return { refusal: "domain" as const };
        }

        const usernameKey = user.userName.toLowerCase();

        if (await isTaken(ctx, organizationId, { address, userNameKey: usernameKey }, row._id)) {
            return { refusal: "conflict" as const };
        }

        // Access first: a refusal of it leaves the user as it was.
        const refusal = await applyAccess(ctx, row, user.active);

        if (refusal) {
            return { refusal };
        }

        await ctx.db.patch("scimUsers", row._id, {
            address,
            displayName: user.displayName ?? (null as never),
            domain,
            externalId: user.externalId ?? (null as never),
            updatedAt: changedAt(ctx, row),
            userName: user.userName,
            userNameKey: usernameKey,
        });

        // The person works there under this address too: whoever removed it before, the directory's is the later word.
        if (user.active && address !== row.address) {
            await allowAddress(ctx, organizationId, address);
        }

        return await readAgain(ctx, row);
    });

/** Closes the access and hides the user. The row stays, because it is what keeps the account closed. */
export const deleteUser = internalMutation
    .input({ connection: vConnection, id: v.string().max(MAX_LENGTH.id) })
    .output(v.union(vRefusal, v.null()))
    .mutation(async ({ args: { connection, id }, ctx }) => {
        const { organizationId } = connection;

        if (!(await isConnected(ctx, connection))) {
            return "disconnected" as const;
        }

        const row = await findRow(ctx, organizationId, id);

        if (!row) {
            return "gone" as const;
        }

        const refusal = await applyAccess(ctx, row, false);

        if (refusal) {
            return refusal;
        }

        await ctx.db.patch("scimUsers", row._id, { deletedAt: ctx.now });

        return null;
    });

export const getUser = internalQuery
    .input({ id: v.string().max(MAX_LENGTH.id), organizationId: vOrganizationId })
    .output(v.union(vUserRow, v.null()))
    .query(async ({ args: { id, organizationId }, ctx }) => {
        const row = await findRow(ctx, organizationId, id);

        return row && viewOf(row);
    });

/** Every user of the directory, or the one with an exact name or directory id. */
export const listUsers = internalQuery
    .input({
        lookup: v.optional(v.object({ attribute: v.union(v.literal("externalId"), v.literal("userName")), value: v.string().max(500) })),
        organizationId: vOrganizationId,
    })
    .output(v.array(vUserRow))
    .query(async ({ args: { lookup, organizationId }, ctx }) => {
        const name = lookup?.attribute === "userName" ? { userNameKey: lookup.value.toLowerCase() } : undefined;
        const directoryId = lookup?.attribute === "externalId" ? { externalId: lookup.value } : undefined;
        const { page } = await ctx.db.scimUsers.findMany({
            consistency: "primary",
            limit: MAX_SCIM_USERS,
            where: { deletedAt: { isNull: true }, organizationId, ...name, ...directoryId },
        });

        return page.toSorted((left, right) => left.createdAt - right.createdAt || String(left._id).localeCompare(String(right._id))).map((row) => viewOf(row));
    });
