/** The one write of an organization's security rules. */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { scheduleOrganizationHostTokenCheck } from "../acp/gateway-token-eligibility";
import { getMemberByOrganizationAndUser, getOrganization } from "../auth/lib/better-auth-queries";
import { requireTeamPlan } from "../billing/team-plan";
import { compareStrings } from "../lib/collections";
import { isUniqueViolation } from "../lib/error-helpers";
import { MAX_LENGTH } from "../lib/validators";
import type { AuditEvent } from "./audit-record";
import { insertAuditEvent } from "./audit-record";
import { domainOfEmail } from "./domain-name";
import { canonicalRange, isInRanges, isRangeKept, MAX_IP_RANGES } from "./ip-ranges";
import { requireOwnSession } from "./own-session";
import type { AccessRefusalReason, OrganizationRules } from "./rules";
import { judgeSignIn } from "./rules";
import { SESSION_MAX_HOURS } from "./session-length";

const conflict = () => new LunoraError("CONFLICT", "The organization's security settings changed since you opened them. Reload to see the change.");

/** `BAD_REQUEST` with this in `data.code`: the caller's own sign-in would not pass the rule they are about to set. */
export const WOULD_LOCK_OUT = "WOULD_LOCK_OUT";

/** `BAD_REQUEST` with this in `data.code`: `sso` was asked for with no working identity provider. */
export const SSO_NOT_SET_UP = "SSO_NOT_SET_UP";

/** `BAD_REQUEST` with this in `data.code`, and the entry in `data.entry`: it is no range of public addresses. */
export const IP_RANGE_INVALID = "IP_RANGE_INVALID";

/** `BAD_REQUEST` with this in `data.code`: the owner has shown no second factor, the only way in if the list turns out to be wrong. */
export const SECOND_FACTOR_NEEDED = "SECOND_FACTOR_NEEDED";

/** What a rule the owner's own sign-in would not pass asks of them first. */
const LOCK_OUT_MESSAGES: Partial<Record<AccessRefusalReason, string>> = {
    ip_address: "You are not at one of these addresses yourself, so the list would lock you out. Add the address you are at now.",
    session_expired: "Your own sign-in is older than that, so it would end now. Sign in again first.",
};

const SIGN_IN_LOCK_OUT_MESSAGE = "Your own sign-in does not meet this rule yet, so it would lock you out. Confirm two-factor first.";

/** The list as it is stored: canonical, in order, each once. An empty one is no rule. */
const rangesToStore = (entries: ReadonlyArray<string>): string[] | undefined => {
    const ranges = entries.map((entry) => {
        const range = canonicalRange(entry);

        if (range === null) {
            throw new LunoraError("BAD_REQUEST", "This is not a public IP address or range", { data: { code: IP_RANGE_INVALID, entry } });
        }

        return range;
    });

    return ranges.length === 0 ? undefined : [...new Set(ranges)].toSorted(compareStrings);
};

/** On keeps the start it has: turning the log on again after a pause starts a new one. */
const nextAuditLogSince = (wanted: boolean | undefined, current: number | undefined, now: number): number | undefined => {
    if (wanted === undefined) {
        return current;
    }

    return wanted ? (current ?? now) : undefined;
};

/** How hard a sign-in rule holds: `strong` accepts everything `sso` accepts and a second factor besides, so `sso` is the tighter. */
const RULE_STRENGTH: Readonly<Record<string, number>> = { sso: 2, strong: 1 };

interface RuleState {
    domainJoin: boolean | undefined;
    ipRanges: ReadonlyArray<string> | undefined;
    sessionMaxHours: number | undefined;
    signInRule: string | undefined;
}

/**
 * Whether a save adds a rule or tightens one that is set, which a frozen organization (not on Team) may not do. Taking a rule back or
 * loosening it, and leaving it as it is, may always be done: nobody is locked out by the freeze, owners included.
 *
 * Only what is plainly looser is free: a sign-in rule that is weaker (`strong` for `sso`) or gone, a longer session or none, an address list
 * that still covers every address it had (a stored range counts as kept when a new range of the same family, no longer in prefix, holds its network
 * address: `/25` widened to `/24`, or a single address a kept range covers), or none, joining switched off. Anything else, such as a swapped list, counts as tightening, and so does
 * a request that loosens one rule while tightening another. An owner can always take a rule back whole and set it again once Team is paid.
 */
export const tightensRules = (before: RuleState, after: RuleState): boolean => {
    const rule = RULE_STRENGTH[after.signInRule ?? ""] ?? 0;
    const hours = after.sessionMaxHours;
    const kept = after.ipRanges ?? [];

    return (
        rule > (RULE_STRENGTH[before.signInRule ?? ""] ?? 0) ||
        (hours !== undefined && (before.sessionMaxHours === undefined || hours < before.sessionMaxHours)) ||
        (after.ipRanges !== undefined && (before.ipRanges === undefined || before.ipRanges.some((range) => !isRangeKept(range, kept)))) ||
        (after.domainJoin === true && before.domainJoin !== true)
    );
};

interface Recorded {
    auditLogSince?: number;
    domainJoin?: boolean;
    ipRanges?: ReadonlyArray<string>;
    sessionMaxHours?: number;
    signInRule?: string;
}

const hoursWord = (hours: number | undefined): string => (hours === undefined ? "none" : String(hours));

/** What a save changed, in the log that was on before it or is on after it: turning the log off is its own last entry. Never throws. */
const recordChanges = async (
    ctx: MutationCtx,
    organizationId: string,
    actorId: string,
    { after, before }: { after: Recorded; before: Recorded },
): Promise<void> => {
    if (after.auditLogSince === undefined && before.auditLogSince === undefined) {
        return;
    }

    const events: AuditEvent[] = [];

    if ((after.auditLogSince === undefined) !== (before.auditLogSince === undefined)) {
        events.push({ actorId, kind: after.auditLogSince === undefined ? "audit_log.turned_off" : "audit_log.turned_on" });
    }

    if (after.domainJoin !== before.domainJoin) {
        events.push({ actorId, kind: after.domainJoin === true ? "security.domain_join_on" : "security.domain_join_off" });
    }

    // That it changed, never the addresses.
    if (after.ipRanges?.join(",") !== before.ipRanges?.join(",")) {
        const word = (ranges: ReadonlyArray<string> | undefined): string => (ranges === undefined ? "none" : "listed");

        events.push({ actorId, from: word(before.ipRanges), kind: "security.ip_ranges_changed", to: word(after.ipRanges) });
    }

    if (after.sessionMaxHours !== before.sessionMaxHours) {
        events.push({ actorId, from: hoursWord(before.sessionMaxHours), kind: "security.session_length_changed", to: hoursWord(after.sessionMaxHours) });
    }

    if (after.signInRule !== before.signInRule) {
        events.push({ actorId, from: before.signInRule ?? "none", kind: "security.sign_in_rule_changed", to: after.signInRule ?? "none" });
    }

    for (const event of events) {
        try {
            await insertAuditEvent(ctx, organizationId, event);
        } catch (error) {
            ctx.log.error("audit.event_write_failed", { error, kind: event.kind, organizationId });
        }
    }
};

export const saveRules = internalMutation
    .input({
        /** Where the owner's own request came from; `null` when it cannot be known. */
        address: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        expectedRevision: v.number(),
        organizationId: v.string().max(MAX_LENGTH.id),
        rules: v.object({
            auditLog: v.optional(v.boolean()),
            domainJoin: v.optional(v.boolean()),
            ipRanges: v.optional(v.array(v.string().max(100)).max(MAX_IP_RANGES)),
            sessionMaxHours: v.optional(v.union(v.number(), v.null())),
            signInRule: v.optional(v.union(v.literal("strong"), v.literal("sso"), v.null())),
        }),
        sessionId: v.union(v.string().max(MAX_LENGTH.id), v.null()),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ revision: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const { address, expectedRevision, organizationId, rules, sessionId, userId } = args;
        const [member, organization, row, provider] = await Promise.all([
            getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary"),
            getOrganization(ctx, organizationId),
            ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } }),
            ctx.db.ssoProvider.findFirst({ consistency: "primary", where: { domainVerified: true, organizationId } }),
        ]);

        if (member?.role !== "owner" || !organization) {
            throw new LunoraError("FORBIDDEN", "Only organization owners can change the organization's security settings");
        }

        const signIn = await requireOwnSession(ctx, sessionId, userId);

        if ((row?.revision ?? 0) !== expectedRevision) {
            throw conflict();
        }

        const signInRule = rules.signInRule === undefined ? row?.signInRule : (rules.signInRule ?? undefined);
        const ipRanges = rules.ipRanges === undefined ? row?.ipRanges : rangesToStore(rules.ipRanges);
        const sessionMaxHours = rules.sessionMaxHours === undefined ? row?.sessionMaxHours : (rules.sessionMaxHours ?? undefined);

        if (rules.sessionMaxHours !== undefined && sessionMaxHours !== undefined && !SESSION_MAX_HOURS.includes(sessionMaxHours)) {
            throw new LunoraError("BAD_REQUEST", "A sign-in cannot be limited to that many hours");
        }

        const next: OrganizationRules = {
            isOwner: true,
            ...(ipRanges && { ipRanges }),
            ...(sessionMaxHours !== undefined && { sessionMaxHours }),
            organizationId,
            organizationName: organization.name,
            ...(signInRule && { signInRule }),
            ...(provider && { sso: { domains: provider.domain.split(","), providerId: provider.providerId } }),
        };
        const user = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

        // A guest's account ends when they sign up, and what a log says of them would not follow (`lib/account-merge.ts`).
        if (user?.isAnonymous === true) {
            throw new LunoraError("FORBIDDEN", "Create an account to change the organization's security settings");
        }

        // Only `true` is stored: joining that is off leaves nothing behind.
        const domainJoin = (rules.domainJoin ?? row?.domainJoin) === true ? true : undefined;
        const auditLogSince = nextAuditLogSince(rules.auditLog, row?.auditLogSince, ctx.now);

        // After the role, the own session and the flag the action asked, so nobody is told to buy Team for what is closed to them anyway. Asked here, where
        // the write happens: a plan that ended while the owner confirmed it is caught. The audit log goes on recording whatever the plan (`audit-record.ts`).
        if (
            tightensRules(
                { domainJoin: row?.domainJoin, ipRanges: row?.ipRanges, sessionMaxHours: row?.sessionMaxHours, signInRule: row?.signInRule },
                { domainJoin, ipRanges, sessionMaxHours, signInRule },
            ) ||
            (auditLogSince !== undefined && row?.auditLogSince === undefined)
        ) {
            await requireTeamPlan(ctx, organizationId);
        }

        // After the plan: an organization that cannot connect an identity provider is not told to connect one.
        if (rules.signInRule === "sso" && !provider) {
            throw new LunoraError("BAD_REQUEST", "Connect your identity provider first", { data: { code: SSO_NOT_SET_UP } });
        }

        // A new list has to hold the owner themselves, second factor or not: the hour that one gives is for a list that was right once.
        const isOutsideOwnList = rules.ipRanges !== undefined && ipRanges !== undefined && (address === null || !isInRanges(address, ipRanges));
        const [refusal] = isOutsideOwnList
            ? [{ reason: "ip_address" as const }]
            : judgeSignIn(
                  [next],
                  signIn,
                  {
                      emailDomain: domainOfEmail(user?.email ?? ""),
                      isInstallationAdmin: user?.role === "admin",
                      twoFactorEnabled: user?.twoFactorEnabled === true,
                  },
                  { address, now: ctx.now },
              );

        if (refusal) {
            throw new LunoraError("BAD_REQUEST", LOCK_OUT_MESSAGES[refusal.reason] ?? SIGN_IN_LOCK_OUT_MESSAGE, {
                data: { code: WOULD_LOCK_OUT, reason: refusal.reason },
            });
        }

        // Asked last: whoever is not in the list has that to correct first.
        // A passkey counts once it has checked the person, which this sign-in shows (one that never does would not let them in later), and while it is there.
        const hasPasskey = async (): Promise<boolean> =>
            signIn.secondFactorKind === "passkey" && (await ctx.db.passkey.findFirst({ consistency: "primary", where: { userId } })) !== null;

        if (rules.ipRanges !== undefined && ipRanges !== undefined && user?.twoFactorEnabled !== true && !(await hasPasskey())) {
            throw new LunoraError(
                "BAD_REQUEST",
                "Turn two-factor on first, or sign in with a passkey that checks you: it is your way back in if the list is wrong.",
                { data: { code: SECOND_FACTOR_NEEDED } },
            );
        }

        if (rules.domainJoin === true && (await ctx.db.organizationDomains.findFirst({ where: { organizationId, verifiedDomain: { gt: "" } } })) === null) {
            throw new LunoraError("BAD_REQUEST", "Verify a domain of your organization first");
        }

        const revision = expectedRevision + 1;

        if (row) {
            const { applied } = await ctx.db.patchIf("organizationSecurity", row._id, {
                // `null` removes the column: clearing a rule leaves nothing stored.
                patch: {
                    auditLogSince: auditLogSince ?? (null as never),
                    domainJoin: domainJoin ?? (null as never),
                    ipRanges: ipRanges ?? (null as never),
                    revision,
                    sessionMaxHours: sessionMaxHours ?? (null as never),
                    signInRule: signInRule ?? (null as never),
                    updatedAt: ctx.now,
                },
                where: { revision: row.revision },
            });

            if (!applied) {
                throw conflict();
            }
        } else {
            try {
                await ctx.db.insert("organizationSecurity", {
                    organizationId,
                    revision,
                    updatedAt: ctx.now,
                    ...(auditLogSince !== undefined && { auditLogSince }),
                    ...(domainJoin && { domainJoin }),
                    ...(ipRanges && { ipRanges }),
                    ...(sessionMaxHours !== undefined && { sessionMaxHours }),
                    ...(signInRule && { signInRule }),
                });
            } catch (error) {
                // Another owner's first save won the unique key.
                throw isUniqueViolation(error) ? conflict() : error;
            }
        }

        await recordChanges(ctx, organizationId, userId, {
            after: { auditLogSince, domainJoin, ipRanges, sessionMaxHours, signInRule },
            before: {
                auditLogSince: row?.auditLogSince,
                domainJoin: row?.domainJoin,
                ipRanges: row?.ipRanges,
                sessionMaxHours: row?.sessionMaxHours,
                signInRule: row?.signInRule,
            },
        });

        // A computer's gateway token outlives the sign-in that got it: those of members the rule shuts out end now.
        await scheduleOrganizationHostTokenCheck(ctx, organizationId);

        ctx.log.event("organization.set_security", { organizationId, revision });

        return { revision };
    });
