/**
 * The access question for the account behind a credential, over `ctx.db`: for a procedure that acts for a person who is not there
 * (a paired computer's gateway token, a scheduled run). The rows differ from `access-reader.ts`, the judge does not.
 */
import type { QueryCtx } from "../_generated/server";
import type { AccessVerdict } from "./access-reader";
import { judgeFacts, ruleOf } from "./access-reader";
import { domainOfEmail } from "./domain-name";
import type { OrganizationRules } from "./rules";
import { INSTALLATION_SSO_METHOD } from "./rules";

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
                isOwner: memberships.some((membership) => membership.organizationId === row.organizationId && membership.role === "owner"),
                organizationId: row.organizationId,
                organizationName: "",
                ...(signInRule && { signInRule }),
                ...(provider && { sso: { domains: provider.domain.split(","), providerId: provider.providerId } }),
            });
        }
    }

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
        ctx.now,
    );
};
