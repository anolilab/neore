/**
 * The domains an organization proved to own. An owner lists one, adds the DNS record it is shown, and asks for the check. A proved
 * domain is what the organization's identity provider may sign in for (`auth/organization-sso.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { bytesToHex } from "../lib/crypto";
import { authAction, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { normalizeDomain } from "./domain-name";
import { checkDomainProof, proofName, proofValue } from "./domain-proof";
import { MAX_DOMAINS } from "./domain-store";
import { isSecurityFeatureOn } from "./features";

const IMPERSONATED = "An organization's domains cannot be changed while impersonating";

/** Every domain of the active organization with the record that proves it. Owners only: until it is proved, the record is a secret of theirs. */
export const listDomains = authQuery
    .input({})
    .output(
        v.array(
            v.object({ createdAt: v.number(), domain: v.string(), id: v.string(), isVerified: v.boolean(), recordName: v.string(), recordValue: v.string() }),
        ),
    )
    .query(async ({ ctx }) => {
        const organization = ctx.user.activeOrganization;
        const member = organization ? await getMemberByOrganizationAndUser(ctx, organization.id, ctx.user.userId, "primary") : null;

        if (!organization || member?.role !== "owner") {
            throw new LunoraError("FORBIDDEN", "Only organization owners can see the organization's domains");
        }

        const { page } = await ctx.db.organizationDomains.findMany({ consistency: "primary", limit: MAX_DOMAINS, where: { organizationId: organization.id } });

        return page
            .map((row) => {
                return {
                    createdAt: row.createdAt,
                    domain: row.domain,
                    id: row._id as string,
                    isVerified: row.verifiedDomain !== undefined,
                    recordName: proofName(row.domain),
                    recordValue: proofValue(row.token),
                };
            })
            .toSorted((left, right) => left.createdAt - right.createdAt);
    });

export const addDomain = authAction
    .use(refuseImpersonated(IMPERSONATED))
    .use(rateLimit("organization/security"))
    .input({ domain: v.string().max(MAX_LENGTH.short), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args, ctx }): Promise<null> => {
        assertOwnOrganizationId(ctx.user, args.organizationId);

        const caller = { organizationId: args.organizationId, userId: ctx.user.userId };

        if (!(await isSecurityFeatureOn("sso", caller))) {
            throw new LunoraError("FORBIDDEN", "This feature is not available for your organization");
        }

        const domain = normalizeDomain(args.domain);

        if (domain === undefined) {
            throw new LunoraError("BAD_REQUEST", "Enter a domain your organization owns, such as example.com");
        }

        return await ctx.runMutation(internal.organization_security.domain_store.addDomainRow, {
            ...caller,
            domain,
            token: bytesToHex(crypto.getRandomValues(new Uint8Array(24))),
        });
    });

/** Asks DNS for the proof now. `missing` and `unknown` change nothing: a record can take a while to be seen everywhere. */
export const checkDomain = authAction
    .use(refuseImpersonated(IMPERSONATED))
    .use(rateLimit("organization/security"))
    .input({ domainId: v.string().max(MAX_LENGTH.id), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ result: v.union(v.literal("found"), v.literal("missing"), v.literal("unknown")) }))
    .action(async ({ args, ctx }): Promise<{ result: "found" | "missing" | "unknown" }> => {
        assertOwnOrganizationId(ctx.user, args.organizationId);

        const target = { ...args, userId: ctx.user.userId };
        const { domain, isVerified, token } = await ctx.runMutation(internal.organization_security.domain_store.readDomainForCheck, target);
        const result = isVerified ? "found" : await checkDomainProof(domain, token);

        if (result === "found") {
            await ctx.runMutation(internal.organization_security.domain_store.markDomainVerified, target);
        }

        return { result };
    });

/** Taking a domain back needs no flag. Its identity provider stops signing in that domain's addresses at once. */
export const removeDomain = authAction
    .use(refuseImpersonated(IMPERSONATED))
    .use(rateLimit("organization/security"))
    .input({ domainId: v.string().max(MAX_LENGTH.id), organizationId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .action(async ({ args, ctx }): Promise<null> => {
        assertOwnOrganizationId(ctx.user, args.organizationId);

        return await ctx.runMutation(internal.organization_security.domain_store.removeDomainRow, { ...args, userId: ctx.user.userId });
    });
