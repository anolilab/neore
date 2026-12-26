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
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";

import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { authLogger } from "../lib/logger";
import { domainOfEmail } from "../organization-security/domain-name";
import { organizationOfProvider, ssoProviderOf } from "./organization-sso";

/** Which organization people with an address of this domain may join, or `undefined`. */
export type DomainJoinReader = (domain: string) => Promise<string | undefined>;

const JOIN_SQL = `SELECT d."organizationId" FROM "organizationDomains" d JOIN "organizationSecurity" r ON r."organizationId" = d."organizationId" JOIN "organization" o ON o."id" = d."organizationId" WHERE d."verifiedDomain" = ? AND r."domainJoin" = 1 LIMIT 1`;

/** Over the Worker's binding: read raw, because neither these hooks nor better-auth's adapter can read `organizationSecurity`. */
export const createDomainJoinReader =
    (database: Pick<D1DatabaseLike, "prepare">): DomainJoinReader =>
    async (domain) => {
        try {
            const row = await database.prepare(JOIN_SQL).bind(domain).first<{ organizationId: string }>();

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
}

const REMOVE_MEMBER_PATH = "/organization/remove-member";
const ACCEPT_INVITATION_PATH = "/organization/accept-invitation";

/** Writes, or renews, the sign-up invitation `inviteOnly()` looks for. It holds no token: only a proved address can use it. */
const admit = async (adapter: JoinAdapter, email: string): Promise<void> => {
    const where = [{ field: "email", value: email }];
    const expiresAt = new Date(Date.now() + ADMISSION_MS);
    const current = (await adapter.findOne({ model: "signUpInvitation", where })) as { acceptedAt?: Date | null; expiresAt: Date | number | string } | null;

    if (current === null) {
        await adapter.create({ data: { createdAt: new Date(), email, expiresAt }, model: "signUpInvitation" });
    } else if (current.acceptedAt || new Date(current.expiresAt) <= new Date()) {
        // One an administrator sent and that still holds is left as it is, with its link.
        await adapter.update({ model: "signUpInvitation", update: { acceptedAt: null, expiresAt, tokenHash: null }, where });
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

export const domainJoin = ({ onJoined, read }: DomainJoinOptions = {}) => {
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
                        const where = [
                            { field: "organizationId", value: member.organizationId },
                            { field: "userId", value: member.userId },
                        ];

                        if (ctx.path === ACCEPT_INVITATION_PATH) {
                            await adapter.deleteMany({ model: "organizationExclusions", where });

                            return;
                        }

                        if ((await adapter.findOne({ model: "organizationExclusions", where })) === null) {
                            await adapter.create({ data: { createdAt: Date.now(), ...member }, model: "organizationExclusions" });
                        }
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

                                    const adapter = ctx.context.adapter as unknown as JoinAdapter;
                                    const { organizationId } = join;
                                    const { userId } = session;

                                    if (
                                        (await adapter.count({ model: "member", where: [{ field: "organizationId", value: organizationId }] })) >=
                                        MEMBERSHIP_LIMIT
                                    ) {
                                        // The account exists, and the offer to join stays in its settings for when there is room.
                                        authLogger.warn("[auth] an organization is full: a new account could not join it by its domain", { organizationId });

                                        return undefined;
                                    }

                                    // An invitation of this organization that is still open says which role was meant.
                                    const invitationWhere: Condition[] = [
                                        { field: "organizationId", value: organizationId },
                                        { field: "email", value: join.email },
                                        { field: "status", value: "pending" },
                                        { field: "expiresAt", operator: "gt", value: new Date() },
                                    ];
                                    const invitation = (await adapter.findOne({ model: "invitation", where: invitationWhere })) as {
                                        id: string;
                                        role?: string | null;
                                    } | null;
                                    const role = invitation?.role ?? "member";

                                    await adapter.create({ data: { createdAt: new Date(), organizationId, role, userId }, model: "member" });

                                    if (invitation) {
                                        await adapter.update({
                                            model: "invitation",
                                            update: { status: "accepted" },
                                            where: [{ field: "id", value: invitation.id }],
                                        });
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

                                    const email = user.email.trim().toLowerCase();
                                    const byDomain = await read?.(domain);

                                    if (byDomain !== undefined) {
                                        await admit(ctx.context.adapter as unknown as JoinAdapter, email);
                                    }

                                    // An organization's own provider created the account: `organization-sso.ts` has found it open to the domain, or the
                                    // person invited, and the invitation needs no second step.
                                    const providerId = ssoProviderOf(ctx);
                                    const organizationId = byDomain ?? (providerId && (await organizationOfProvider(ctx.context.adapter, providerId)));

                                    if (organizationId) {
                                        joining.set(ctx.context, { email, organizationId });
                                    }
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
                    createdAt: { required: true, type: "number" },
                    organizationId: { required: true, type: "string" },
                    userId: { required: true, type: "string" },
                },
            },
        },
    } satisfies BetterAuthPlugin;
};
