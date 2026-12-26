/**
 * Closing an account's access for an organization's directory (`scim/`), and opening it again. Closing ends the membership here and now; what
 * already holds a sign-in, a key or a paired computer is ended by jobs, and is refused meanwhile by the one access check
 * (`organization-security/access-reader.ts`), which reads the directory's row. The sign-ins of an account an administrator suspended end here too.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { queueMemberHostTokenCheck } from "../acp/gateway-token-eligibility";
import { queueOrganizationSharePrune } from "../agent/org-share-jobs";
import { queueSeatSync } from "../billing/seats";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { enqueueJob } from "../lib/job-queue";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { isAccountClosed, isClosedByDirectory } from "../organization-security/access-rows";
import { queueNotePrune } from "../project-notes/sweep";
import { excludedAddressDigest } from "./lib/excluded-address";
import { isOwnerRole } from "./lib/owner-role";
import { syncTeamMemberCount } from "./lib/team-count";

interface Person {
    email: string;
    organizationId: string;
    userId: string;
}

/** A membership changed outside better-auth's routes: the jobs its hook queues for them (`auth.ts`). None of them throws. */
const queueMembershipJobs = async ({ organizationId, userId }: Person): Promise<void> => {
    await queueSeatSync(organizationId);
    await queueOrganizationSharePrune(organizationId);
    await queueNotePrune(organizationId);
    await queueMemberHostTokenCheck(organizationId, userId);
};

/** Whether the person is the only owner left: an organization without one could never be managed again. */
export const isOnlyOwner = async (ctx: Pick<MutationCtx, "db">, organizationId: string, userId: string): Promise<boolean> => {
    const { page: members } = await ctx.db.member.findMany({ consistency: "primary", where: { organizationId } });
    const owners = members.filter((member) => isOwnerRole(member.role));

    return owners.length === 1 && owners[0]?.userId === userId;
};

export const findMembership = async (ctx: Pick<MutationCtx, "db">, organizationId: string, userId: string) =>
    await ctx.db.member.findFirst({ consistency: "primary", where: { organizationId, userId } });

/** Ends the membership and everything that came with it, and starts ending the account's sign-ins, keys and computers. Safe to run twice. */
export const closeMembership = async (ctx: MutationCtx, person: Person): Promise<void> => {
    const { email, organizationId, userId } = person;

    // Before the membership goes: a call that stops halfway is made again only while there is one.
    await enqueueJob(internal.auth.account_access.endCredentials, { userId }, { shardKey: ROOT_SHARD_KEY });
    await enqueueJob(internal.chat.pause_scope.pauseClosedAccount, { userId }, { shardKey: userId });

    const { page: teams } = await ctx.db.team.findMany({ limit: 20, where: { organizationId } });

    if (teams.length > 0) {
        const { page: places } = await ctx.db.teamMember.findMany({ limit: 20, where: { teamId: { in: teams.map((team) => team._id as string) }, userId } });

        for (const place of places) {
            await ctx.db.delete("teamMember", place._id);
            await syncTeamMemberCount(ctx, place.teamId);
        }
    }

    const { page: memberships } = await ctx.db.member.findMany({ consistency: "primary", limit: 5, where: { organizationId, userId } });

    for (const membership of memberships) {
        await ctx.db.delete("member", membership._id);
    }

    const addressDigest = await excludedAddressDigest(email);

    // Also once the directory is disconnected: who it closed out is out until an owner invites them.
    if ((await ctx.db.organizationExclusions.findFirst({ consistency: "primary", where: { addressDigest, organizationId } })) === null) {
        await ctx.db.insert("organizationExclusions", { addressDigest, createdAt: ctx.now, organizationId, userId });
    }

    await queueMembershipJobs(person);
};

/** Lets an address join again that was kept out: the directory says this person works there. */
export const allowAddress = async (ctx: MutationCtx, organizationId: string, email: string): Promise<void> => {
    const exclusion = await ctx.db.organizationExclusions.findFirst({
        consistency: "primary",
        where: { addressDigest: await excludedAddressDigest(email), organizationId },
    });

    if (exclusion) {
        await ctx.db.delete("organizationExclusions", exclusion._id);
    }
};

/** Whether the person can be a member: they are one, or there is room for one more. */
export const hasRoomFor = async (ctx: Pick<MutationCtx, "db">, organizationId: string, userId: string): Promise<boolean> => {
    if ((await findMembership(ctx, organizationId, userId)) !== null) {
        return true;
    }

    const { page: members } = await ctx.db.member.findMany({ consistency: "primary", limit: MEMBERSHIP_LIMIT, where: { organizationId } });

    return members.length < MEMBERSHIP_LIMIT;
};

/** Gives a person whose access was closed their membership back. Ask {@link hasRoomFor} first. */
export const reopenMembership = async (ctx: MutationCtx, person: Person): Promise<void> => {
    const { email, organizationId, userId } = person;

    await allowAddress(ctx, organizationId, email);

    if ((await findMembership(ctx, organizationId, userId)) === null) {
        await ctx.db.insert("member", { createdAt: ctx.now, organizationId, role: "member", userId });
        await queueMembershipJobs(person);
    }
};

/** Sessions, or keys, one run ends: a session costs three D1 statements (read, delete, its history row). */
const CREDENTIAL_PAGE = 10;

/** Ends one page of the person's sessions (web, desktop, phone, extension); how many it ended. */
const endSessionPage = async (ctx: MutationCtx, userId: string): Promise<number> => {
    const { page: sessions } = await ctx.db.session.findMany({ consistency: "primary", limit: CREDENTIAL_PAGE, where: { userId } });

    for (const session of sessions) {
        await ctx.db.delete("session", session._id);
    }

    return sessions.length;
};

/**
 * Ends every session (web, desktop, phone, extension) and API key of a closed account, then its paired computers on its own shard. A page a
 * run. Asks each time whether the account is still closed: a late run must not sign out somebody who was let back in.
 */
export const endCredentials = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { userId }, ctx }) => {
        if (!(await isClosedByDirectory(ctx, userId))) {
            return null;
        }

        const endedSessions = await endSessionPage(ctx, userId);

        const { page: keys } =
            endedSessions > 0 ? { page: [] } : await ctx.db.apikey.findMany({ consistency: "primary", limit: CREDENTIAL_PAGE, where: { referenceId: userId } });

        for (const key of keys) {
            await ctx.db.delete("apikey", key._id);
        }

        await (endedSessions + keys.length > 0
            ? enqueueJob(internal.auth.account_access.endCredentials, { userId }, { shardKey: ROOT_SHARD_KEY })
            : enqueueJob(internal.devices.closed_account.removeDevices, { userId }, { shardKey: userId }));

        return null;
    });

/**
 * Ends the sign-ins of a suspended account (`auth/admin.ts#banUser`), a page a run until none is left, so one that raced the suspension goes too.
 * Its keys and computers stay: they are refused while the suspension stands. Asks each time whether the account is still closed, as
 * {@link endCredentials} does.
 */
export const endSignInsOfSuspendedAccount = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { userId }, ctx }) => {
        if ((await isAccountClosed(ctx, userId)) && (await endSessionPage(ctx, userId)) > 0) {
            await enqueueJob(internal.auth.account_access.endSignInsOfSuspendedAccount, { userId }, { shardKey: userId });
        }

        return null;
    });
