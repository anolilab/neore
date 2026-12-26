/**
 * The access question for the account behind a credential, over `ctx.db`: for a procedure that acts for a person who is not there
 * (a paired computer's gateway token, a scheduled run). The rows differ from `access-reader.ts`, the judge does not.
 */
import type { QueryCtx } from "../_generated/server";
import { isOwnerRole } from "../auth/lib/owner-role";
import type { AccessVerdict } from "./access-reader";
import { judgeFacts, ruleOf } from "./access-reader";
import { domainOfEmail } from "./domain-name";
import type { OrganizationRules } from "./rules";
import { INSTALLATION_SSO_METHOD } from "./rules";
import { isSuspended } from "./suspension";

/** The organization whose directory closed the account (`scim/store.ts`): the same rows, and the same conditions, as the Worker's reader asks. */
const readClosedBy = async (
    ctx: Pick<QueryCtx, "db">,
    user: { _id: unknown; role?: string },
): Promise<{ organizationId: string; organizationName: string } | undefined> => {
    const { page: closed } =
        user.role === "admin"
            ? { page: [] }
            : await ctx.db.scimUsers.findMany({ consistency: "primary", where: { active: false, userId: user._id as string } });

    if (closed.length === 0) {
        return undefined;
    }

    // Every row, in one read: those of organizations that lost the domain since say nothing, and must not hide one that counts.
    const { page: proved } = await ctx.db.organizationDomains.findMany({
        consistency: "primary",
        where: { verifiedDomain: { in: [...new Set(closed.map((row) => row.domain))] } },
    });
    const holders = proved
        .filter(({ organizationId, verifiedDomain }) => closed.some((row) => row.organizationId === organizationId && row.domain === verifiedDomain))
        .map((domain) => domain.organizationId);

    if (holders.length === 0) {
        return undefined;
    }

    const organization = await ctx.db.organization.findFirst({
        consistency: "primary",
        where: { _id: { in: holders.map((id) => ctx.db.asId("organization", id)) } },
    });

    return organization ? { organizationId: organization._id as string, organizationName: organization.name } : undefined;
};

/**
 * Whether the account may do nothing at all any more: suspended, or closed by an organization's directory. For work that runs without the
 * person (a schedule, a trigger, a run that goes on by itself). A sign-in rule is not asked: nobody signs in for that work.
 */
export const isAccountClosed = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string): Promise<boolean> => {
    const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

    // Gone is another matter, which whoever asks has its own words for.
    if (!user) {
        return false;
    }

    return isSuspended(user, ctx.now) || (await readClosedBy(ctx, user)) !== undefined;
};

/**
 * What closed the account, for a claim that can wait: a directory's closure brings a pause that holds the work, a suspension ends it. An account
 * under both is the directory's. Whoever treats the two alike asks {@link isAccountClosed}.
 */
export const accountClosure = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string): Promise<"directory" | "suspension" | undefined> => {
    const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

    if (!user) {
        return undefined;
    }

    if ((await readClosedBy(ctx, user)) !== undefined) {
        return "directory";
    }

    return isSuspended(user, ctx.now) ? "suspension" : undefined;
};

/** Whether a directory keeps the account closed now, by every condition the access check has. What takes credentials down asks this first. */
export const isClosedByDirectory = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

    return user !== null && (await readClosedBy(ctx, user)) !== undefined;
};

export const judgeAccount = async (ctx: Pick<QueryCtx, "db" | "now">, userId: string): Promise<AccessVerdict> => {
    const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

    if (!user) {
        return { status: "gone" };
    }

    const { page: memberships } = await ctx.db.member.findMany({ consistency: "primary", where: { userId } });
    const organizationIds = memberships.map((membership) => membership.organizationId);
    const rules: OrganizationRules[] = [];

    if (organizationIds.length > 0) {
        const { page: rows } = await ctx.db.organizationSecurity.findMany({ consistency: "primary", where: { organizationId: { in: organizationIds } } });

        const { page: providers } = await ctx.db.ssoProvider.findMany({
            consistency: "primary",
            where: { domainVerified: true, organizationId: { in: organizationIds } },
        });

        for (const row of rows) {
            const signInRule = ruleOf(row.signInRule ?? null);
            const provider = providers.find((candidate) => candidate.organizationId === row.organizationId);

            // The name is only for a message to a person, and nobody reads one here.
            rules.push({
                isOwner: memberships.some((membership) => membership.organizationId === row.organizationId && isOwnerRole(membership.role)),
                organizationId: row.organizationId,
                organizationName: "",
                ...(signInRule && { signInRule }),
                ...(provider && { sso: { domains: provider.domain.split(","), providerId: provider.providerId } }),
            });
        }
    }

    const closedBy = await readClosedBy(ctx, user);

    // Most accounts are in no organization with a rule: what they could prove is read only when it is asked.
    const [passkey, accounts] =
        rules.length === 0
            ? [null, []]
            : await Promise.all([
                  ctx.db.passkey.findFirst({ where: { userId } }),
                  ctx.db.account.findMany({ where: { userId } }).then((result) => result.page),
              ]);
    const providerIds = accounts.map((account) => account.providerId);

    return judgeFacts(
        {
            account: {
                banned: user.banned === true,
                ...(closedBy && { closedBy }),
                emailDomain: domainOfEmail(user.email),
                isInstallationAdmin: user.role === "admin",
                twoFactorEnabled: user.twoFactorEnabled === true,
                ...(user.banExpires !== undefined && { banExpires: user.banExpires }),
                ...(user.banReason !== undefined && { banReason: user.banReason }),
            },
            rules,
            signIn: {
                hasInstallationSso: providerIds.includes(INSTALLATION_SSO_METHOD),
                hasPasskey: passkey !== null,
                kind: "credential",
                ssoProviderIds: providerIds,
            },
        },
        // Nobody is asking from anywhere: this is work for a person who is not there.
        { address: undefined, now: ctx.now },
    );
};
