import type { Infer } from "lunorash/server";

/**
 * Billing functions for organization billing settings and member credits.
 *
 * Payments run through Creem (`billing/`): checkout and the customer portal,
 * and a webhook that lands here as `applyCreemSubscription` to set the
 * organization's tier. This file holds the application-level settings (tier,
 * credits, models) that tier drives.
 */
import { LunoraError } from "lunorash/server";
import type { Doc } from "../_generated/dataModel";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { claimLease, releaseClaim } from "../lib/claim-once";
import { patchBetterAuthRow } from "../lib/better-auth-dates";
import { adminMutation, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { getMemberByOrganizationAndUser, getOrganization, getUser } from "./lib/better-auth-queries";
import { isOwnerRole } from "./lib/owner-role";
import { getUserEffectiveSettings } from "./lib/settings-resolver";
import { resolveUserPlan } from "./lib/plan";
import { addCredits, computeGatewayCredits, creditsLeftOf, vBillingMode } from "./lib/gateway-credits";
import { applyGatewayDeduction } from "./lib/gateway-deduction";
import { creemTierPatch } from "../billing/plans";
import { queueTeamEndedMail, teamEndingPatch } from "../billing/team-ended";
import { authLogger } from "../lib/logger";
import { patchRow, withoutUndefined } from "../lib/patch";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_SUPPORT_ACTOR, AUDIT_SYSTEM_ACTOR } from "../organization-security/audit-kinds";
import { recordAuditEvent } from "../organization-security/audit-record";

/** Valid billing tiers. */
type BillingTier = "free" | "pro" | "enterprise";

/**
 * `v` has no `enum`, so the tier union is spelled out — and it is spelled out at
 * each use site rather than hoisted to a shared const, because codegen resolves an
 * INLINE validator expression but not a bare const reference.
 * Hoisting it produced `baseTier: unknown` in `_generated/api.ts`, which then
 * surfaced in `apps/web` as `Type '{}' is not assignable to type 'ReactNode'`.
 */

// Default credits per user for each tier
const DEFAULT_CREDITS_PER_USER: Record<BillingTier, number> = {
    enterprise: 10_000,
    free: 100,
    pro: 1000,
};

// Default allowed models for each tier
const DEFAULT_ALLOWED_MODELS: Record<BillingTier, string[]> = {
    enterprise: [], // Empty means all models allowed
    free: ["gemini-1.5-flash", "claude-3-haiku-20240307"],
    pro: ["gemini-1.5-flash", "gemini-1.5-pro", "claude-3-haiku-20240307", "claude-3-5-sonnet-20241022", "gpt-4o-mini"],
};

/**
 * Get billing information for the active organization.
 */
export const getBillingInfo = authQuery
    .output(
        v.union(
            v.object({
                allowedModels: v.optional(v.array(v.string())),
                baseTier: v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise")),
                billingEmail: v.optional(v.union(v.string(), v.null())),
                creditsPerUser: v.number(),
                creemCustomerId: v.optional(v.union(v.string(), v.null())),
                creemSubscriptionId: v.optional(v.union(v.string(), v.null())),
                isOwner: v.boolean(),
            }),
            v.null(),
        ),
    )
    .query(async ({ ctx: context }) => {
        const orgId = context.user.activeOrganization?.id;

        if (!orgId) {
            return null;
        }

        const org = await getOrganization(context, orgId);

        if (!org) {
            return null;
        }

        const baseTier: BillingTier = org.baseTier ?? "free";

        // `baseTier` spelled out rather than `BillingTier`. Codegen prints this
        // annotation verbatim into `_generated/api.ts` WITHOUT the import, so a
        // local alias here becomes `Cannot find name` there. Exporting the alias fixes that and costs 59 unrelated `TS4023:
        // has or is using name … from external module` errors elsewhere, so the
        // name is kept out of the printed type instead.
        const isOwner = isOwnerRole(context.user.activeOrganization?.role);

        const result: {
            allowedModels?: string[];
            baseTier: "enterprise" | "free" | "pro";
            billingEmail?: string | null;
            creditsPerUser: number;
            creemCustomerId?: string | null;
            creemSubscriptionId?: string | null;
            isOwner: boolean;
        } = {
            baseTier,
            creditsPerUser: org.creditsPerUser ?? DEFAULT_CREDITS_PER_USER[baseTier],
            isOwner,
        };

        // Members see the plan and credit allowance only. The contact e-mail, the model list and the Creem ids are for owners.
        if (isOwner) {
            result.allowedModels = org.allowedModels ?? DEFAULT_ALLOWED_MODELS[baseTier];
            result.billingEmail = org.billingEmail ?? null;
            result.creemCustomerId = org.creemCustomerId ?? null;
            result.creemSubscriptionId = org.creemSubscriptionId ?? null;
        }

        return result;
    });

/**
 * Get member credits information for a specific user in the active organization.
 * Returns the credit override (if any) and usage information.
 */
const vGetMemberCreditsOutput = v.union(
    v.object({
        creditOverride: v.union(v.number(), v.null()),
        effectiveCredits: v.number(),
        orgDefault: v.number(),
        resetAt: v.union(v.number(), v.null()),
        usedCredits: v.number(),
        userId: v.string(),
    }),
    v.null(),
);

export const getMemberCredits = authQuery
    .input({
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(vGetMemberCreditsOutput))
    .query(async ({ args: { userId }, ctx: context }): Promise<Infer<typeof vGetMemberCreditsOutput>> => {
        const orgId = context.user.activeOrganization?.id;

        if (!orgId) {
            return null;
        }

        const targetUserId = userId ?? context.user.userId;
        const orgRole = context.user.activeOrganization?.role;

        // Another member's credits are an owner/admin view (`listMemberCredits`).
        if (targetUserId !== context.user.userId && orgRole !== "owner" && orgRole !== "admin") {
            throw new LunoraError("FORBIDDEN", "Only organization owners and admins can view other members' credits");
        }

        // Get the member credits record
        const memberCredits = await context.db.memberCredits.findFirst({ where: { organizationId: orgId, userId: targetUserId } });

        // Get organization defaults
        const org = await getOrganization(context, orgId);
        const baseTier: BillingTier = org?.baseTier ?? "free";
        const orgCreditsPerUser = org?.creditsPerUser ?? DEFAULT_CREDITS_PER_USER[baseTier];

        return {
            creditOverride: memberCredits?.creditOverride ?? null,
            effectiveCredits: memberCredits?.creditOverride ?? orgCreditsPerUser,
            orgDefault: orgCreditsPerUser,
            resetAt: memberCredits?.resetAt ?? null,
            usedCredits: memberCredits?.usedCredits ?? 0,
            userId: targetUserId,
        };
    });

/**
 * Update the active organization's own billing preferences: contact e-mail and
 * the allowed-model list. Owner only.
 *
 * The TIER and credit allowance are deliberately not here. They are what the
 * customer pays for — the tier is set by the Creem webhook
 * (`applyCreemSubscription`) — so an owner setting them would be granting
 * themselves a plan; anyone can create an org and own it. Beyond the webhook
 * they are platform-admin operations: `setOrganizationBillingTier` and
 * `setMemberCreditOverride`.
 */
export const updateBillingSettings = authMutation
    .use(rateLimit("billing/update"))
    .input({
        allowedModels: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        billingEmail: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .mutation(async ({ args, ctx: context }) => {
        const orgId = context.user.activeOrganization?.id;

        if (!orgId) {
            throw new LunoraError("FORBIDDEN", "No active organization");
        }

        const orgRole = context.user.activeOrganization?.role;

        // Only owners can update billing settings
        if (!isOwnerRole(orgRole)) {
            throw new LunoraError("FORBIDDEN", "Only organization owners can update billing settings");
        }

        const organizationId = context.db.asId("organization", orgId);
        const org = await context.db.organization.findFirst({ where: { _id: organizationId } });

        if (!org) {
            throw new LunoraError("NOT_FOUND", "Organization not found");
        }

        const updates: { allowedModels?: string[]; billingEmail?: string } = {};

        if (args.allowedModels !== undefined) {
            updates.allowedModels = args.allowedModels;
        }

        if (args.billingEmail !== undefined) {
            updates.billingEmail = args.billingEmail;
        }

        if (Object.keys(updates).length > 0) {
            await patchBetterAuthRow(context.db, "organization", org, withoutUndefined(updates));
        }

        await recordAuditEvent(context, orgId, {
            actorId: context.user.userId,
            kind: "billing.settings_changed",
            to: Object.keys(updates).join(","),
            viaSupport: Boolean(context.user.impersonatedBy),
        });

        context.log.event("billing.update_billing_settings", {
            organizationId: orgId,
            updatedAllowedModels: args.allowedModels !== undefined,
            updatedBillingEmail: args.billingEmail !== undefined,
        });
    });

/**
 * Set an organization's billing tier and per-user credit allowance.
 * PLATFORM ADMIN only — see `updateBillingSettings` for why.
 */
export const setOrganizationBillingTier = adminMutation
    .use(rateLimit("billing/update"))
    .input({
        baseTier: v.optional(v.union(v.literal("free"), v.literal("pro"), v.literal("enterprise"))),
        creditsPerUser: v.optional(
            v.number().check((n) => Number.isFinite(n) && n >= 0, { message: "creditsPerUser must be >= 0", schema: { minimum: 0, type: "number" } }),
        ),
        organizationId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const organizationId = context.db.asId("organization", args.organizationId);
        const org = await context.db.organization.findFirst({ where: { _id: organizationId } });

        if (!org) {
            throw new LunoraError("NOT_FOUND", "Organization not found");
        }

        const tierChange = args.baseTier !== undefined && args.baseTier !== org.baseTier ? { after: args.baseTier, before: org.baseTier } : undefined;
        const updates = withoutUndefined({
            baseTier: args.baseTier,
            creditsPerUser: args.creditsPerUser,
            ...(tierChange && teamEndingPatch(tierChange, context.now)),
        });

        if (Object.keys(updates).length > 0) {
            await patchBetterAuthRow(context.db, "organization", org, updates);
        }

        if (args.baseTier !== undefined && tierChange) {
            await queueTeamEndedMail(context, org, tierChange, context.now);
            await recordAuditEvent(context, args.organizationId, {
                actorId: AUDIT_SUPPORT_ACTOR,
                from: org.baseTier ?? "free",
                kind: "billing.plan_changed",
                to: args.baseTier,
            });
        }

        context.log.event("billing.set_organization_billing_tier", {
            baseTier: args.baseTier,
            organizationId,
            updatedCreditsPerUser: args.creditsPerUser !== undefined,
        });

        return null;
    });

/**
 * Write the tier a Creem subscription grants onto its subject
 * (`billing/webhook.ts`): the buyer's user row for Pro, the organization for
 * Team. The rule is `billing/plans.ts#creemTierPatch`. Idempotent: the values
 * come from the stored subscription, so a redelivered event writes the same
 * row again.
 */
export const applyCreemSubscription = internalMutation
    .input({
        baseTier: v.union(v.literal("free"), v.literal("pro")),
        creemCustomerId: v.optional(v.string()),
        creemPurchaserId: v.optional(v.string()),
        creemSubscriptionId: v.string(),
        referenceId: v.string(),
        subject: v.union(v.literal("organization"), v.literal("user")),
    })
    .output(v.null())
    .mutation(async ({ args: { referenceId, subject, ...update }, ctx: context }) => {
        const row = subject === "user" ? await getUser(context, referenceId) : await getOrganization(context, referenceId);

        if (!row) {
            authLogger.warn("Creem subscription names no row", { referenceId, subject, subscriptionId: update.creemSubscriptionId });

            return null;
        }

        const patch = creemTierPatch(row, update);

        if (patch) {
            if (subject === "user") {
                await patchBetterAuthRow(context.db, "user", row as Doc<"user">, patch);
            } else {
                const tierChange = { after: update.baseTier, before: row.baseTier };

                await patchBetterAuthRow(context.db, "organization", row as Doc<"organization">, {
                    ...patch,
                    ...(row.baseTier !== update.baseTier && teamEndingPatch(tierChange, context.now)),
                });

                if (row.baseTier !== update.baseTier) {
                    await queueTeamEndedMail(context, row as Doc<"organization">, tierChange, context.now);
                    await recordAuditEvent(context, referenceId, {
                        actorId: AUDIT_SYSTEM_ACTOR,
                        from: row.baseTier ?? "free",
                        kind: "billing.plan_changed",
                        to: update.baseTier,
                    });
                }
            }
        }

        return null;
    });

/**
 * Set a credit override for a member of an organization.
 * PLATFORM ADMIN only: an override is a credit grant, and org admins could
 * otherwise grant themselves any allowance.
 */
export const setMemberCreditOverride = adminMutation
    .use(rateLimit("billing/update"))
    .input({
        creditOverride: v.union(v.number(), v.null()),
        organizationId: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .mutation(async ({ args: { creditOverride, organizationId: orgId, userId }, ctx: context }) => {
        // Verify the target user is a member of the organization
        const member = await getMemberByOrganizationAndUser(context, orgId, userId);

        if (!member) {
            throw new LunoraError("NOT_FOUND", "User is not a member of this organization");
        }

        // Find existing member credits record
        const existingCredits = await context.db.memberCredits.findFirst({ where: { organizationId: orgId, userId } });

        if (existingCredits) {
            // Update existing record
            if (creditOverride === null) {
                // Remove the override: `undefined` makes `patchRow` drop the field.
                await patchRow(context.db, "memberCredits", existingCredits, {
                    creditOverride: undefined,
                });
            } else {
                await context.db.patch("memberCredits", existingCredits._id, {
                    creditOverride,
                });
            }
        } else if (creditOverride !== null) {
            // Create new record only if setting an override
            await context.db.insert("memberCredits", {
                creditOverride,
                memberId: member._id,
                organizationId: orgId,
                usedCredits: 0,
                userId,
            });
        }

        context.log.event("billing.set_member_credit_override", { cleared: creditOverride === null, organizationId: orgId, userId });
    });

/** A member's credits in an organization as a charge sees them, or `null` when they have no record: no record is not charged. */
export const readChargedCredits = async (
    context: Parameters<typeof getUserEffectiveSettings>[0],
    orgId: string,
    userId: string,
): Promise<{ limit: number; resetsAt?: number; used: number } | null> => {
    const record = await context.db.memberCredits.findFirst({ where: { organizationId: orgId, userId } });

    if (!record) {
        return null;
    }

    const { credits } = await getUserEffectiveSettings(context, userId, orgId);

    return { limit: credits, used: record.usedCredits ?? 0, ...(record.resetAt != null && { resetsAt: record.resetAt }) };
};

/**
 * The credits a member has left for an organization, or `null` when they have no record. No record is
 * not charged (`applyGatewayDeduction`), so there is no balance to refuse on. Read by the workflow's video
 * pre-check, which must agree with what the deduction will do.
 */
export const creditsLeftQuery = internalQuery
    .input({ orgId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ creditsLeft: v.union(v.number(), v.null()) }))
    .query(async ({ args: { orgId, userId }, ctx: context }) => {
        const credits = await readChargedCredits(context, orgId, userId);

        return { creditsLeft: credits && creditsLeftOf(credits.limit, credits.used) };
    });

/**
 * The run plan for a run acting in one organization: its paid tier when the user is still a member, or the
 * user's own Pro, or `null` for a personal run (`organizationId: null`). Admins run any model. The same
 * organization decides the gate, the quota and the credits, so none of them can disagree.
 */
export const getRunPlanForOrganizationQuery = internalQuery
    .input({ organizationId: v.union(v.string().max(MAX_LENGTH.id), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ isAdmin: v.boolean(), plan: v.union(v.literal("premium"), v.null()) }))
    .query(async ({ args: { organizationId, userId }, ctx: context }) => {
        const user = await getUser(context, userId);
        const membership = organizationId ? await getMemberByOrganizationAndUser(context, organizationId, userId) : null;
        const organization = membership && organizationId ? await getOrganization(context, organizationId) : null;

        return { isAdmin: user?.role === "admin", plan: resolveUserPlan(user, [organization]) };
    });

export const deductCreditsFromGateway = internalMutation
    .input({
        billingMode: v.optional(v.from(vBillingMode)),
        byokFeeRate: v.optional(v.number()),
        costMicrodollars: v.number(),
        modelId: v.string(),
        orgId: v.optional(v.string()),
        requestId: v.string(),
        tokenRef: v.optional(v.string()),
        userId: v.string(),
    })
    .mutation(async ({ args, ctx: context }) => {
        // Idempotent on `requestId` — the gateway retries usage reports.
        await applyGatewayDeduction(context, args);
    });

/** The claim scope a taken video reservation holds its lease under. Its key is the reservation's request id. */
export const VIDEO_RESERVATION_SCOPE = "video-reservation";

/**
 * A ceiling past the fal poll's worst case (60 status checks, each a fetch with its own deadline, plus a second each). A run still
 * waiting on fal past it is swept as lost, and its reservation is given back (an under-charge, never an over-charge).
 */
const VIDEO_RESERVATION_LEASE_MS = 60 * 60 * 1000;

/** Long enough for the sweep to find a lapsed lease, and for a repeat of the request to find the reservation settled. */
const VIDEO_RESERVATION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Takes a platform run's clip cost from the member's credits before the paid call, and refuses when they
 * have fewer left. The check and the deduction are one mutation, so two runs cannot both pass on the same
 * balance. The deduction is the one `deductCreditsFromGateway` makes, keyed on `requestId`, so the charge
 * made after the run is then a no-op. A taken reservation is also leased in the same mutation (`VIDEO_RESERVATION_SCOPE`).
 * `"refused"` is a refusal. `"busy"` means the reservation is still leased by a run in flight. `"already"` means it is
 * reserved and settled (its clip was charged), so this request id must not reserve again. No organization or no
 * credit record is not refused, as in chat.
 */
export const reserveGatewayCredits = internalMutation
    .input({
        costMicrodollars: v.number().check((value) => value >= 0, { message: "Negative cost" }),
        modelId: v.string().max(MAX_LENGTH.short),
        orgId: v.string().max(MAX_LENGTH.id),
        requestId: v.string().max(MAX_LENGTH.long),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.object({
            outcome: v.union(v.literal("taken"), v.literal("already"), v.literal("refused"), v.literal("busy")),
            rowId: v.optional(v.string()),
        }),
    )
    .mutation(async ({ args, ctx: context }) => {
        const prior = await context.db
            .query("gatewayUsageDeductions")
            .withIndex("by_requestId", (q) => q.eq("requestId", args.requestId))
            .first();

        if (prior) {
            // A lease still on the reservation means its run is in flight (or died and is not yet swept): refuse the second run.
            const lease = await context.db
                .query("idempotencyClaims")
                .withIndex("by_scope_key", (q) => q.eq("scope", VIDEO_RESERVATION_SCOPE).eq("key", args.requestId))
                .first();

            return { outcome: lease?.leaseExpiresAt === undefined ? "already" : "busy" };
        }

        const record = await context.db.memberCredits.findFirst({ where: { organizationId: args.orgId, userId: args.userId } });

        if (record) {
            const settings = await getUserEffectiveSettings(context, args.userId, args.orgId);
            const credits = computeGatewayCredits({ billingMode: "platform", costMicrodollars: args.costMicrodollars });

            if (credits > creditsLeftOf(settings.credits, record.usedCredits)) {
                return { outcome: "refused" };
            }
        }

        const deduction = await applyGatewayDeduction(context, { ...args, billingMode: "platform" });

        // Only a deduction writes a ledger row. Without one (no credit record, a free cost, no organization) nothing was taken
        // and nothing needs a lease: the clip is charged to nothing, as in chat.
        if (deduction !== "deducted") {
            return { outcome: "taken" };
        }

        const reservation = await context.db
            .query("gatewayUsageDeductions")
            .withIndex("by_requestId", (q) => q.eq("requestId", args.requestId))
            .first();

        if (!reservation) {
            throw new LunoraError("INTERNAL", "Reservation row missing after deduction");
        }

        // The lease is taken in the same mutation as the deduction, so a run evicted in between leaves neither half. Its lapse names
        // this row, so a lapse that runs after the row was released and taken again cannot refund the newer reservation.
        await releaseClaim(context, VIDEO_RESERVATION_SCOPE, args.requestId);
        await claimLease(context, VIDEO_RESERVATION_SCOPE, args.requestId, {
            leaseMs: VIDEO_RESERVATION_LEASE_MS,
            onLapse: {
                args: JSON.stringify({ requestId: args.requestId, rowId: String(reservation._id) }),
                target: internal.auth.billing.releaseGatewayCredits.__lunoraRef,
            },
            ttlMs: VIDEO_RESERVATION_TTL_MS,
            userId: args.userId,
        });

        return { outcome: "taken", rowId: String(reservation._id) };
    });

/**
 * Gives back a reservation from `reserveGatewayCredits` whose paid work produced no clip: removes its ledger
 * row and the credits it took, and its lease. With no row (never taken, or already released) it does nothing.
 * The lease is cleared even then, so a lapse the sweep schedules for a released reservation does nothing.
 */
export const releaseGatewayCredits = internalMutation
    .input({ requestId: v.string().max(MAX_LENGTH.long), rowId: v.optional(v.string().max(MAX_LENGTH.id)) })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const row = await context.db
            .query("gatewayUsageDeductions")
            .withIndex("by_requestId", (q) => q.eq("requestId", args.requestId))
            .first();

        // A lapse names the row it was taken for. When that row is gone, or is a newer reservation, the lapse is stale: leave it alone.
        if (args.rowId !== undefined && String(row?._id) !== args.rowId) {
            return null;
        }

        await releaseClaim(context, VIDEO_RESERVATION_SCOPE, args.requestId);

        if (!row) {
            return null;
        }

        const record = await context.db.memberCredits.findFirst({ where: { organizationId: row.orgId, userId: row.userId } });

        if (record) {
            await context.db.patch("memberCredits", record._id, { usedCredits: Math.max(addCredits(record.usedCredits, -row.creditsDeducted), 0) });
        }

        await context.db.delete("gatewayUsageDeductions", row._id);

        return null;
    });

/**
 * Get the list of members with their credit information for the active organization.
 * Useful for the admin UI to show all members and their credit status.
 */
const vListMemberCreditsOutput = v.array(
    v.object({
        creditOverride: v.union(v.number(), v.null()),
        effectiveCredits: v.number(),
        role: v.string(),
        usedCredits: v.number(),
        userEmail: v.union(v.string(), v.null()),
        userId: v.string(),
        userName: v.union(v.string(), v.null()),
    }),
);

export const listMemberCredits = authQuery
    .output(v.from(vListMemberCreditsOutput))
    .query(async ({ ctx: context }): Promise<Infer<typeof vListMemberCreditsOutput>> => {
        const orgId = context.user.activeOrganization?.id;

        if (!orgId) {
            return [];
        }

        const orgRole = context.user.activeOrganization?.role;

        // Only owners and admins can view all member credits
        if (orgRole !== "owner" && orgRole !== "admin") {
            return [];
        }

        // Get organization defaults
        const org = await getOrganization(context, orgId);
        const baseTier: BillingTier = org?.baseTier ?? "free";
        const orgCreditsPerUser = org?.creditsPerUser ?? DEFAULT_CREDITS_PER_USER[baseTier];

        // Get all members
        const { page: members } = await context.db.member.findMany({ where: { organizationId: orgId } });

        // Get all member credits for this org
        const { page: allCredits } = await context.db.memberCredits.findMany({ where: { organizationId: orgId } });

        // Create a map of userId -> credits
        const creditsMap = new Map(allCredits.map((c) => [c.userId, c]));

        // Combine member info with credits
        const result = await Promise.all(
            members.map(async (member) => {
                const user = await context.db.user.findFirst({ where: { _id: context.db.asId("user", member.userId) } });
                const credits = creditsMap.get(member.userId);

                return {
                    creditOverride: credits?.creditOverride ?? null,
                    effectiveCredits: credits?.creditOverride ?? orgCreditsPerUser,
                    role: member.role,
                    usedCredits: credits?.usedCredits ?? 0,
                    userEmail: user?.email ?? null,
                    userId: member.userId,
                    userName: user?.name ?? null,
                };
            }),
        );

        return result;
    });
