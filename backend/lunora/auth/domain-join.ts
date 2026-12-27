/**
 * Joining an organization by a company address, for an account that does not exist yet.
 *
 * Registration stays invite-only (`inviteOnly()`) until an owner turns joining on for the domains the organization proved
 * (`organizationSecurity.domainJoin`). Then a person who PROVED an address of one of them may create an account, and is a member from the
 * first sign-in: the account is there because of the organization. An account that was there before is never joined to anything here: its
 * holder accepts the offer themselves (`domain-membership.ts`), because membership holds their whole account to the organization's rules.
 *
 * The plugin goes ahead of `inviteOnly()`: it writes the invitation that gate asks for, for this address and a few minutes. So the gate
 * itself is unchanged, and every way in that ends in a verified address (a mailed link or code, a social account, single sign-on) passes it alike.
 * A password sign-up proves no address and still needs its invitation link.
 */
import type { D1DatabaseLike } from "@lunora/d1";
import { getCurrentAdapter } from "@better-auth/core/context";
import { canonicalEmail } from "@lunora/auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";

import { internal } from "../_generated/internal";
import type { TeamPlanReader } from "../billing/team-plan";
import { isTeamLimitInForce, isTeamPlan } from "../billing/team-plan";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { enqueueJob } from "../lib/job-queue";
import { authLogger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { domainOfEmail } from "../organization-security/domain-name";
import { excludedAddressDigest } from "./lib/excluded-address";
import { organizationOfProvider, ssoProviderOf } from "./organization-sso";

/** Which organization a person with this address may join, or `undefined`. */
export type DomainJoinReader = (address: string) => Promise<string | undefined>;

/** What the organization's directory (`scim/`) says of the address decides, where it says anything; else the owner's switch for the domain. */
const JOIN_SQL = `SELECT d."organizationId" FROM "organizationDomains" d JOIN "organization" o ON o."id" = d."organizationId" LEFT JOIN "organizationSecurity" r ON r."organizationId" = d."organizationId" LEFT JOIN "scimUsers" s ON s."organizationId" = d."organizationId" AND s."address" = ? WHERE d."verifiedDomain" = ? AND COALESCE(s."active", r."domainJoin", 0) = 1 LIMIT 1`;

/** Over the Worker's binding: read raw, because neither these hooks nor better-auth's adapter can read `organizationSecurity`. */
export const createDomainJoinReader =
    (database: Pick<D1DatabaseLike, "prepare">): DomainJoinReader =>
    async (address) => {
        const domain = domainOfEmail(address);

        if (domain === undefined) {
            return undefined;
        }

        try {
            const row = await database.prepare(JOIN_SQL).bind(canonicalEmail(address), domain).first<{ organizationId: string }>();

            return row?.organizationId ?? undefined;
        } catch (error) {
            // Nobody joins by it then. A person with an invitation of their own still signs up.
            authLogger.error("[auth] the domains that people may join by could not be read", { error });

            return undefined;
        }
    };

/** How long the invitation written for a sign-up holds. Only the sign-up that is running needs it. */
const ADMISSION_MS = 5 * 60 * 1000;

export interface Joined {
    organizationId: string;
    role: string;
    userId: string;
}

export interface DomainJoinOptions {
    /** Told of a new member: the audit log and the seats of a paid plan. */
    onJoined?: (joined: Joined) => Promise<void>;
    read?: DomainJoinReader;
    /** The plan of an organization: without Team, a new account signs in and is not added. Unset: nobody is refused. */
    teamPlan?: TeamPlanReader;
}

interface Condition {
    field: string;
    operator?: "gt";
    value: unknown;
}

interface JoinAdapter {
    count: (input: { model: string; where: Condition[] }) => Promise<number>;
    create: (input: { data: Record<string, unknown>; model: string }) => Promise<unknown>;
    deleteMany: (input: { model: string; where: Condition[] }) => Promise<unknown>;
    findOne: (input: { model: string; where: Condition[] }) => Promise<unknown>;
    update: (input: { model: string; update: Record<string, unknown>; where: Condition[] }) => Promise<unknown>;
    updateMany: (input: { model: string; update: Record<string, unknown>; where: Condition[] }) => Promise<unknown>;
}

/** Where the store has transactions, the user this request just created is only visible inside its own. */
const adapterOf = async (ctx: { context: { adapter: unknown } }): Promise<JoinAdapter> =>
    (await getCurrentAdapter(ctx.context.adapter as never)) as unknown as JoinAdapter;

const REMOVE_MEMBER_PATH = "/organization/remove-member";
const ACCEPT_INVITATION_PATH = "/organization/accept-invitation";

/**
 * Writes, or renews, the sign-up invitation `inviteOnly()` looks for. It holds no token: only a proved address can use it. One an
 * administrator revoked does not hold such an address back: the organization's owner has let it in.
 */
const admit = async (adapter: JoinAdapter, email: string): Promise<void> => {
    const where = [{ field: "email", value: email }];
    const expiresAt = new Date(Date.now() + ADMISSION_MS);
    const read = async () =>
        (await adapter.findOne({ model: "signUpInvitation", where })) as { acceptedAt?: Date | null; expiresAt: Date | number | string } | null;
    let current = await read();

    if (current === null) {
        try {
            await adapter.create({ data: { createdAt: new Date(), email, expiresAt }, model: "signUpInvitation" });

            return;
        } catch (error) {
            // The same person signing up twice at once: the other one wrote it.
            current = await read();

            if (current === null) {
                throw error;
            }
        }
    }

    if (current.acceptedAt || new Date(current.expiresAt) <= new Date()) {
        // One an administrator sent and that still holds is left as it is, with its link.
        await adapter.update({ model: "signUpInvitation", update: { acceptedAt: null, expiresAt, tokenHash: null }, where });
    }
};

/** The organization's invitation of this address that is still open. */
const openInvitation = async (adapter: JoinAdapter, organizationId: string, email: string): Promise<{ id: string; role?: string | null } | null> =>
    (await adapter.findOne({
        model: "invitation",
        where: [
            { field: "organizationId", value: organizationId },
            { field: "email", value: email },
            { field: "status", value: "pending" },
            { field: "expiresAt", operator: "gt", value: new Date() },
        ],
    })) as { id: string; role?: string | null } | null;

const exclusionOf = async (organizationId: string, email: string): Promise<Condition[]> => [
    { field: "organizationId", value: organizationId },
    { field: "addressDigest", value: await excludedAddressDigest(email) },
];

/** Whether an owner removed the person with this address from the organization. */
const isKeptOut = async (adapter: JoinAdapter, organizationId: string, email: string): Promise<boolean> =>
    (await adapter.findOne({ model: "organizationExclusions", where: await exclusionOf(organizationId, email) })) !== null;

/** Never throws: the person is a member already, and a row left behind only matters after they are out again. */
const allowBack = async (adapter: JoinAdapter, organizationId: string, email: string): Promise<void> => {
    try {
        await adapter.deleteMany({ model: "organizationExclusions", where: await exclusionOf(organizationId, email) });
    } catch (error) {
        authLogger.error("[auth] the row that kept a person out is still there after they came back", { error, organizationId });
    }
};

/** Never throws: the removal is made, and answering it as failed would make an owner do it again for nothing. */
const keepOut = async (adapter: JoinAdapter, { email, organizationId, userId }: { email: string; organizationId: string; userId: string }): Promise<void> => {
    try {
        const addressDigest = await excludedAddressDigest(email);

        if (!(await isKeptOut(adapter, organizationId, email))) {
            await adapter.create({ data: { addressDigest, createdAt: Date.now(), organizationId, userId }, model: "organizationExclusions" });
        }

        // An invitation from before the removal would let them back in, with a role nobody means any more.
        await adapter.updateMany({
            model: "invitation",
            update: { status: "canceled" },
            where: [
                { field: "organizationId", value: organizationId },
                { field: "email", value: canonicalEmail(email) },
                { field: "status", value: "pending" },
            ],
        });
        // Back in by the offer in the moment before the row above was there.
        await adapter.deleteMany({
            model: "member",
            where: [
                { field: "organizationId", value: organizationId },
                { field: "userId", value: userId },
            ],
        });
    } catch (error) {
        authLogger.error("[auth] the row that keeps a removed member out was not written; a job tries again", { error, organizationId, userId });

        try {
            await enqueueJob(internal.auth.domain_membership.keepOutOfOrganization, { organizationId, userId }, { shardKey: ROOT_SHARD_KEY });
        } catch (jobError) {
            authLogger.error("[auth] a removed member can join again by their address: neither the row nor its job was written", {
                error: jobError,
                organizationId,
                userId,
            });
        }
    }
};

/** The member a better-auth route answered with: `{ member }`, or the member itself. */
const memberOf = (returned: unknown): { organizationId: string; userId: string } | undefined => {
    if (typeof returned !== "object" || returned === null || returned instanceof Error) {
        return undefined;
    }

    const member = ("member" in returned ? returned.member : returned) as { organizationId?: unknown; userId?: unknown } | null;

    return typeof member?.organizationId === "string" && typeof member.userId === "string"
        ? { organizationId: member.organizationId, userId: member.userId }
        : undefined;
};

/** Whether the organization may take another person: it is on Team, or the limit is off. A read that fails counts as no: nobody is added half-way. */
const mayAdd = async (teamPlan: TeamPlanReader | undefined, organizationId: string): Promise<boolean> => {
    if (!teamPlan || !isTeamLimitInForce()) {
        return true;
    }

    try {
        const facts = await teamPlan(organizationId);

        return facts === null || isTeamPlan(facts);
    } catch (error) {
        authLogger.error("[auth] the plan of an organization could not be read: a new account was not added to it", { error, organizationId });

        return false;
    }
};

export const domainJoin = ({ onJoined, read, teamPlan }: DomainJoinOptions = {}) => {
    /** What the account being created in a request joins, until its first session is written. */
    const joining = new WeakMap<object, { email: string; organizationId: string }>();

    return {
        hooks: {
            after: [
                {
                    // Someone an owner removed has the same address as before: without this they would be back with one click.
                    handler: createAuthMiddleware(async (ctx) => {
                        const member = memberOf(ctx.context.returned);

                        if (!member || ctx.context.returned instanceof APIError) {
                            return;
                        }

                        const adapter = ctx.context.adapter as unknown as JoinAdapter;
                        const person = (await adapter.findOne({ model: "user", where: [{ field: "id", value: member.userId }] })) as { email: string } | null;

                        if (!person) {
                            return;
                        }

                        await (ctx.path === ACCEPT_INVITATION_PATH
                            ? allowBack(adapter, member.organizationId, person.email)
                            : keepOut(adapter, { ...member, email: person.email }));
                    }),
                    matcher: (ctx) => ctx.path === REMOVE_MEMBER_PATH || ctx.path === ACCEPT_INVITATION_PATH,
                },
            ],
        },
        id: "neore-domain-join",
        init: () => {
            return {
                options: {
                    databaseHooks: {
                        session: {
                            create: {
                                before: async (session, ctx) => {
                                    const join = ctx ? joining.get(ctx.context) : undefined;

                                    if (!join || !ctx) {
                                        return undefined;
                                    }

                                    joining.delete(ctx.context);

                                    const adapter = await adapterOf(ctx);
                                    const { email, organizationId } = join;
                                    const { userId } = session;
                                    const person = (await adapter.findOne({ model: "user", where: [{ field: "id", value: userId }] })) as {
                                        email: string;
                                    } | null;

                                    // The session of the account this request created, and of no other.
                                    if (person === null || canonicalEmail(person.email) !== email) {
                                        return undefined;
                                    }

                                    if (
                                        (await adapter.count({ model: "member", where: [{ field: "organizationId", value: organizationId }] })) >=
                                        MEMBERSHIP_LIMIT
                                    ) {
                                        // The account exists, and the offer to join stays in its settings for when there is room.
                                        authLogger.warn("[auth] an organization is full: a new account could not join it by its domain", { organizationId });

                                        return undefined;
                                    }

                                    if (!(await mayAdd(teamPlan, organizationId))) {
                                        // The account exists and signs in; the offer to join stays in its settings for when the organization is on Team.
                                        authLogger.warn("[auth] an organization is not on the Team plan: a new account could not join it by its domain", {
                                            organizationId,
                                        });

                                        return undefined;
                                    }

                                    // An invitation of this organization that is still open says which role was meant.
                                    const invitation = await openInvitation(adapter, organizationId, email);
                                    const role = invitation?.role ?? "member";

                                    await adapter.create({ data: { createdAt: new Date(), organizationId, role, userId }, model: "member" });

                                    if (invitation) {
                                        await adapter.update({
                                            model: "invitation",
                                            update: { status: "accepted" },
                                            where: [{ field: "id", value: invitation.id }],
                                        });
                                        await allowBack(adapter, organizationId, email);
                                    }

                                    await onJoined?.({ organizationId, role, userId });

                                    return { data: { ...session, activeOrganizationId: organizationId } };
                                },
                            },
                        },
                        user: {
                            create: {
                                before: async (user, ctx) => {
                                    const domain = user.emailVerified === true && user.isAnonymous !== true ? domainOfEmail(user.email) : undefined;

                                    if (domain === undefined || !ctx) {
                                        return;
                                    }

                                    const adapter = await adapterOf(ctx);
                                    const email = canonicalEmail(user.email);
                                    // An organization's own provider can create accounts for that organization alone. `organization-sso.ts` has found it open
                                    // to the domain, or the person invited, and the invitation needs no second step.
                                    const providerId = ssoProviderOf(ctx);
                                    const byProvider = providerId === undefined ? undefined : await organizationOfProvider(adapter, providerId);
                                    const byDomain = await read?.(email);
                                    const organizationId = byProvider ?? byDomain;

                                    if (organizationId === undefined) {
                                        return;
                                    }

                                    const isInvited = (await openInvitation(adapter, organizationId, email)) !== null;

                                    if (!isInvited && (await isKeptOut(adapter, organizationId, email))) {
                                        return;
                                    }

                                    if (byDomain === organizationId) {
                                        // Through the store itself: `inviteOnly()` reads it there, not inside this sign-up's transaction.
                                        await admit(ctx.context.adapter as unknown as JoinAdapter, email);
                                    }

                                    joining.set(ctx.context, { email, organizationId });
                                },
                            },
                        },
                    },
                },
            };
        },
        schema: {
            organizationExclusions: {
                fields: {
                    addressDigest: { required: true, returned: false, type: "string" },
                    createdAt: { required: true, type: "number" },
                    organizationId: { required: true, type: "string" },
                    userId: { required: false, type: "string" },
                },
            },
        },
    } satisfies BetterAuthPlugin;
};
