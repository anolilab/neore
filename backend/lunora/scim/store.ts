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
import { allowAddress, closeMembership, findMembership, isOnlyOwner, reopenMembership } from "../auth/account-access";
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

/** Why a change was not made: another user has the name or address, the domain is not the organization's, no room, or its only owner. */
const vRefusal = v.union(v.literal("conflict"), v.literal("domain"), v.literal("full"), v.literal("gone"), v.literal("only_owner"));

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

/** The organization a token speaks for. Found by its hash alone: the token itself is stored nowhere. */
export const authenticate = internalMutation
    .input({ tokenHash: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .mutation(async ({ args: { tokenHash }, ctx }) => {
        const token = await ctx.db.scimTokens.findFirst({ consistency: "primary", where: { tokenHash } });

        if (!token) {
            return null;
        }

        if (ctx.now - (token.lastUsedAt ?? 0) > LAST_USED_STEP_MS) {
            await ctx.db.patch("scimTokens", token._id, { lastUsedAt: ctx.now });
        }

        return token.organizationId;
    });

const isOwnDomain = async (ctx: Pick<MutationCtx, "db">, organizationId: string, domain: string | undefined): Promise<boolean> =>
    domain !== undefined &&
    (await ctx.db.organizationDomains.findFirst({ consistency: "primary", where: { organizationId, verifiedDomain: domain } })) !== null;

/** The account the row stands for: the one it is bound to, or a member with its address. */
const accountOf = async (ctx: MutationCtx, row: Row): Promise<{ email: string; userId: string } | null> => {
    const user = await ctx.db.user.findFirst({
        consistency: "primary",
        // `emailCanonical` is missing on accounts from before the column.
        where: row.userId === undefined ? { OR: [{ emailCanonical: row.address }, { email: row.address }] } : { _id: ctx.db.asId("user", row.userId) },
    });

    if (!user) {
        return null;
    }

    const userId = user._id as string;

    // Bound already, or only now because the person is a member: what never joined is not the directory's to close.
    return row.userId !== undefined || (await findMembership(ctx, row.organizationId, userId)) !== null ? { email: user.email, userId } : null;
};

/** Makes the row say what the directory says of the person's access, and does what follows. A call that stopped halfway is finished by the next. */
const applyAccess = async (ctx: MutationCtx, row: Row, isActive: boolean): Promise<"only_owner" | undefined> => {
    if (row.active && isActive) {
        return undefined;
    }

    const account = await accountOf(ctx, row);
    const isMember = account !== null && (await findMembership(ctx, row.organizationId, account.userId)) !== null;

    // Closed already, with nothing left of the membership.
    if (row.active === isActive && !isMember) {
        return undefined;
    }

    if (!isActive && account && (await isOnlyOwner(ctx, row.organizationId, account.userId))) {
        return "only_owner";
    }

    // The row first: it is what the access check reads, so the account is refused before anything is taken down.
    await ctx.db.patch("scimUsers", row._id, { active: isActive, updatedAt: ctx.now, ...(account && { userId: account.userId }) });

    if (isActive) {
        await allowAddress(ctx, row.organizationId, row.address);
    }

    if (account) {
        const person = { ...account, organizationId: row.organizationId };

        await (isActive ? reopenMembership(ctx, person) : closeMembership(ctx, person));
        await recordAuditEvent(ctx, row.organizationId, {
            actorId: AUDIT_SYSTEM_ACTOR,
            kind: isActive ? "scim.access_restored" : "scim.access_closed",
            subjectId: account.userId,
        });
    }

    return undefined;
};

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
    .input({ organizationId: vOrganizationId, user: vUserInput })
    .output(vOutcome)
    .mutation(async ({ args: { organizationId, user }, ctx }) => {
        const { active, ...fields } = user;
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

        const { page: all } = known ? { page: [] } : await ctx.db.scimUsers.findMany({ limit: MAX_SCIM_USERS, where: { organizationId } });

        if (all.length >= MAX_SCIM_USERS) {
            return { refusal: "full" as const };
        }

        const values = { ...fields, address, domain, updatedAt: ctx.now, userNameKey: usernameKey };

        await (known
            ? ctx.db.patch("scimUsers", known._id, {
                  ...values,
                  deletedAt: null as never,
                  displayName: fields.displayName ?? (null as never),
                  externalId: fields.externalId ?? (null as never),
              })
            : // Active as it is written, so that an inactive one goes through the same change as any other.
              ctx.db.insert("scimUsers", { ...values, active: true, createdAt: ctx.now, organizationId }));

        const row = await ctx.db.scimUsers.findFirst({ consistency: "primary", where: { address, organizationId } });

        if (!row) {
            return { refusal: "gone" as const };
        }

        // Also one an owner removed before: that the directory sends them now is the later word.
        if (active) {
            await allowAddress(ctx, organizationId, address);
        }

        const refusal = await applyAccess(ctx, row, active);

        return refusal ? { refusal } : await readAgain(ctx, row);
    });

/** What PUT and PATCH end in: the whole user as it is to be. */
export const saveUser = internalMutation
    .input({ id: v.string().max(MAX_LENGTH.id), organizationId: vOrganizationId, user: vUserInput })
    .output(vOutcome)
    .mutation(async ({ args: { id, organizationId, user }, ctx }) => {
        const row = await findRow(ctx, organizationId, id);

        if (!row) {
            return { refusal: "gone" as const };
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
            updatedAt: ctx.now,
            userName: user.userName,
            userNameKey: usernameKey,
        });

        return await readAgain(ctx, row);
    });

/** Closes the access and hides the user. The row stays, because it is what keeps the account closed. */
export const deleteUser = internalMutation
    .input({ id: v.string().max(MAX_LENGTH.id), organizationId: vOrganizationId })
    .output(v.union(vRefusal, v.null()))
    .mutation(async ({ args: { id, organizationId }, ctx }) => {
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
            where: { organizationId, ...name, ...directoryId },
        });

        return page
            .filter((row) => row.deletedAt === undefined)
            .toSorted((left, right) => left.createdAt - right.createdAt || String(left._id).localeCompare(String(right._id)))
            .map((row) => viewOf(row));
    });
