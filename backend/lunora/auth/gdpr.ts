/**
 * Erasure of the auth tables a deleted account owns, on the account-deletion
 * workflow's shard (`gdpr/steps/`).
 *
 * Plain functions over the caller's `ctx`, so each write stays in the caller's
 * transaction. The GDPR steps call them and write no auth table themselves.
 * Every delete uses the row's own typed `_id`: a cast to `Id<TableName>` would
 * make the advisor read it as a write to every table.
 */
import { canonicalEmail } from "@lunora/auth";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { schedulePrune } from "../agent/org-share-jobs";
import { BATCH, deleteOneByOne, full, type BatchResult } from "../gdpr/batch";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { scheduleNotePrune } from "../project-notes/sweep";
import { recordAuditEvent } from "../organization-security/audit-record";

/** Every session of the user (`session.userId` is indexed). */
export const deleteSessionsOf = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const sessions = await ctx.db.session.findMany({ where: { userId: userId as Id<"user"> } }).then((result) => result.page);

    for (const row of sessions) {
        await ctx.db.delete("session", row._id);
    }
};

/** Every API key of the user, and first the approved codes one could still be made from (`auth/cli-device-auth.ts`). */
export const deleteApiKeysOf = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const { page: codes } = await ctx.db.deviceCode.findMany({ where: { userId } });

    for (const row of codes) {
        await ctx.db.delete("deviceCode", row._id);
    }

    const { page: keys } = await ctx.db.apikey.findMany({ where: { referenceId: userId } });

    for (const row of keys) {
        await ctx.db.delete("apikey", row._id);
    }
};

/** Every linked sign-in account of the user (`account.userId` is indexed). */
export const deleteAccountsOf = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const accounts = await ctx.db.account.findMany({ where: { userId: userId as Id<"user"> } }).then((result) => result.page);

    for (const row of accounts) {
        await ctx.db.delete("account", row._id);
    }
};

/** The user's settings and AI preferences rows. */
export const deleteUserSettingRows = async (ctx: MutationCtx, userId: string): Promise<void> => {
    const [settings, aiPreferences] = await Promise.all([
        ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .collect(),
        ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .collect(),
    ]);

    // Audited tables: one delete at a time (`gdpr/batch.ts`).
    await deleteOneByOne(settings, (row) => ctx.db.delete("userSettings", row._id));
    await deleteOneByOne(aiPreferences, (row) => ctx.db.delete("aiUserPreferences", row._id));
};

/**
 * Keep the credit ledger, drop the owner: rewrite up to one batch of the user's
 * `gatewayUsageDeductions` to {@link DELETED_USER_MARKER}. It terminates because a
 * rewritten row stops matching.
 */
export const anonymiseGatewayUsage = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const rows = await ctx.db
        .query("gatewayUsageDeductions")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .take(BATCH);

    await Promise.all(rows.map((row) => ctx.db.patch("gatewayUsageDeductions", row._id, { userId: DELETED_USER_MARKER })));

    return { hasMore: full(rows) };
};

/**
 * One batch of each identity row of the user that {@link deleteIdentityRows}
 * removes, read before any delete. Invitations are matched by the normalised
 * email, and only when there is one.
 */
export const readIdentityRows = async (ctx: MutationCtx, { userEmail, userId }: { userEmail: string; userId: string }) => {
    const id = userId as Id<"user">;
    const email = userEmail.trim().toLowerCase();

    const [
        twoFactors,
        passkeys,
        deviceCodes,
        members,
        memberCredits,
        teamMembers,
        apiKeys,
        invitations,
        signUpInvitations,
        ssoProviders,
        exclusions,
        directoryUsers,
    ] = await Promise.all([
        ctx.db.twoFactor.findMany({ limit: BATCH, where: { userId: id } }).then((result) => result.page),
        ctx.db.passkey.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.deviceCode.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.member.findMany({ limit: BATCH, where: { userId: id } }).then((result) => result.page),
        ctx.db.memberCredits.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.teamMember.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.apikey.findMany({ limit: BATCH, where: { referenceId: userId } }).then((result) => result.page),
        email ? ctx.db.invitation.findMany({ limit: BATCH, where: { email } }).then((result) => result.page) : Promise.resolve([]),
        email ? ctx.db.signUpInvitation.findMany({ limit: BATCH, where: { email } }).then((result) => result.page) : Promise.resolve([]),
        ctx.db.ssoProvider.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.organizationExclusions.findMany({ limit: BATCH, where: { userId } }).then((result) => result.page),
        ctx.db.scimUsers
            .findMany({ limit: BATCH, where: email ? { OR: [{ userId }, { address: canonicalEmail(email) }] } : { userId } })
            .then((result) => result.page),
    ]);

    return {
        apiKeys,
        deviceCodes,
        directoryUsers,
        exclusions,
        invitations,
        memberCredits,
        members,
        passkeys,
        signUpInvitations,
        ssoProviders,
        teamMembers,
        twoFactors,
    };
};

export type IdentityRows = Awaited<ReturnType<typeof readIdentityRows>>;

/** Deletes the rows {@link readIdentityRows} returned, one at a time (every delete fires the audit triggers). */
export const deleteIdentityRows = async (ctx: MutationCtx, rows: IdentityRows): Promise<void> => {
    for (const row of rows.twoFactors) {
        await ctx.db.delete("twoFactor", row._id);
    }

    for (const row of rows.passkeys) {
        await ctx.db.delete("passkey", row._id);
    }

    for (const row of rows.deviceCodes) {
        await ctx.db.delete("deviceCode", row._id);
    }

    for (const row of rows.members) {
        await ctx.db.delete("member", row._id);
    }

    // The erased user's own shares go under `ownerId` (`agent/gdpr.ts`); this is for any share a stale row left behind.
    const organizationIds = new Set(rows.members.map((row) => row.organizationId));

    for (const organizationId of organizationIds) {
        // Written without the account's id: the member rows are gone, and the log's own erasure (`audit-gdpr.ts`) need not find this one.
        await recordAuditEvent(ctx, organizationId, { actorId: DELETED_USER_MARKER, kind: "member.left", to: "account_deleted" });
        await schedulePrune(ctx, organizationId);
        await scheduleNotePrune(ctx, organizationId);
    }

    for (const row of rows.memberCredits) {
        await ctx.db.delete("memberCredits", row._id);
    }

    for (const row of rows.teamMembers) {
        await ctx.db.delete("teamMember", row._id);
    }

    for (const row of rows.apiKeys) {
        await ctx.db.delete("apikey", row._id);
    }

    for (const row of rows.invitations) {
        await ctx.db.delete("invitation", row._id);
    }

    for (const row of rows.signUpInvitations) {
        await ctx.db.delete("signUpInvitation", row._id);
    }

    // The directory's record of the person, with their name and address. The directory may send them again: it is the company's own.
    for (const row of rows.directoryUsers) {
        await ctx.db.delete("scimUsers", row._id);
    }

    for (const row of rows.exclusions) {
        // The organization's decision outlives the account, without naming it: otherwise a new account with the same address would undo it.
        await ctx.db.patch("organizationExclusions", row._id, { userId: null as never });
    }

    // The identity provider is the organization's and stays: only who connected it is forgotten.
    for (const row of rows.ssoProviders) {
        await ctx.db.patch("ssoProvider", row._id, { userId: DELETED_USER_MARKER });
    }
};

/** The `user` row itself, last, once nothing else points at it. */
export const deleteUserRecord = async (ctx: MutationCtx, userId: Id<"user">): Promise<void> => {
    const user = await ctx.db.user.findFirst({ where: { _id: userId } });

    if (user) {
        await ctx.db.delete("user", userId);
    }
};

/**
 * Erases one batch of the account's approved hosts and revocations: account deletion (`gdpr/workflows/deletion-workflow.ts`) and the
 * admin cleanup (`admin/cleanup.ts`) each repeat it, one call per round. Each round reads from the start, since the rows read are the rows deleted.
 */
export const deleteEventWebhookHostsOf = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<BatchResult> => {
    // From the primary: a replica that has not seen an approval would leave it behind the erasure.
    const hosts = await ctx.db.eventWebhookHosts.findMany({ consistency: "primary", limit: BATCH, where: { userId } });

    await deleteOneByOne(hosts.page, async (row) => await ctx.db.delete("eventWebhookHosts", row._id));

    const revocations = await ctx.db.eventWebhookRevocations.findMany({ consistency: "primary", limit: BATCH, where: { userId } });

    await deleteOneByOne(revocations.page, async (row) => await ctx.db.delete("eventWebhookRevocations", row._id));

    return { hasMore: !hosts.isDone || !revocations.isDone };
};
