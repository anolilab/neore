/**
 * Whether proved domains are still proved. A domain changes hands: whoever registers it next would find it claimed here, and its new
 * addresses open to the old owner's identity provider. So DNS is asked every day, and a domain whose record has been gone for
 * {@link PROOF_GRACE_MS} is taken back. Its owners are written to when it is first missed and when it goes. No answer from DNS says nothing.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { sendDomainProofMissing } from "../email/functions";
import { DEFAULT_EMAIL_LOCALE } from "../email/locale";
import { storedLanguageOf } from "../email/stored-language";
import { MEMBERSHIP_LIMIT } from "../lib/constants";
import { enqueueJob } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_SYSTEM_ACTOR } from "./audit-kinds";
import { recordAuditEvent } from "./audit-record";
import { checkDomainProof, PROOF_GRACE_MS } from "./domain-proof";
import { syncProviderDomains } from "./domain-store";

const recheckLogger = logger.scope("organization-domains");

/** Domains one run asks DNS about; the next run goes on after them. */
const RECHECK_PAGE = 10;

export const listProvedDomains = internalQuery
    .input({ cursor: v.optional(v.string()) })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), domains: v.array(v.object({ domain: v.string(), id: v.string(), token: v.string() })) }))
    .query(async ({ args, ctx }) => {
        const page = await ctx.db.organizationDomains.findMany({ cursor: args.cursor, limit: RECHECK_PAGE, where: { verifiedDomain: { gt: "" } } });

        return {
            continueCursor: page.isDone ? null : page.continueCursor,
            domains: page.page.map((row) => {
                return { domain: row.domain, id: row._id as string, token: row.token };
            }),
        };
    });

/** What DNS said of one domain. Answers whom to tell of a change, if there is one: nobody hears of the same thing twice. */
export const recordRecheck = internalMutation
    .input({ domainId: v.string().max(MAX_LENGTH.id), isProved: v.boolean() })
    .output(v.union(v.object({ isLapsed: v.boolean(), lapsesAt: v.number(), owners: v.array(v.object({ email: v.string(), userId: v.string() })) }), v.null()))
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.organizationDomains.findFirst({
            consistency: "primary",
            where: { _id: ctx.db.asId("organizationDomains", args.domainId) },
        });

        if (row?.verifiedDomain === undefined) {
            return null;
        }

        const { organizationId, proofMissingSince } = row;

        if (args.isProved) {
            if (proofMissingSince !== undefined) {
                await ctx.db.patch("organizationDomains", row._id, { proofMissingSince: null as never });
            }

            return null;
        }

        const lapsesAt = (proofMissingSince ?? ctx.now) + PROOF_GRACE_MS;
        const isLapsed = lapsesAt <= ctx.now;

        if (proofMissingSince !== undefined && !isLapsed) {
            return null;
        }

        // `null` removes a column: a domain taken back is listed as unproved, with the same record to prove it again. `verifiedAt` stays: it is read by
        // nothing that decides who signs in or joins (that is `verifiedDomain`), and it tells `domain-store.ts` that this organization proved the domain
        // once, so proving it again is a repair and needs no Team.
        await ctx.db.patch(
            "organizationDomains",
            row._id,
            isLapsed ? { proofMissingSince: null as never, verifiedDomain: null as never } : { proofMissingSince: ctx.now },
        );

        if (isLapsed) {
            await syncProviderDomains(ctx, organizationId);
            await recordAuditEvent(ctx, organizationId, { actorId: AUDIT_SYSTEM_ACTOR, kind: "domain.lapsed", to: row.domain });
        }

        const { page: owners } = await ctx.db.member.findMany({ limit: MEMBERSHIP_LIMIT, where: { organizationId, role: "owner" } });
        const { page: people } =
            owners.length === 0
                ? { page: [] }
                : await ctx.db.user.findMany({ limit: MEMBERSHIP_LIMIT, where: { _id: { in: owners.map((owner) => ctx.db.asId("user", owner.userId)) } } });

        return {
            isLapsed,
            lapsesAt,
            owners: people.map((person) => {
                return { email: person.email, userId: String(person._id) };
            }),
        };
    });

/** Asks DNS about a page of domains, on the jobs queue. Safe to deliver twice: each step reads what the one before it stored. */
export const recheckDomains = internalAction
    .input({ cursor: v.optional(v.string()) })
    .output(v.null())
    .action(async ({ args, ctx }): Promise<null> => {
        const { continueCursor, domains } = await ctx.runQuery(internal.organization_security.domain_recheck.listProvedDomains, args);

        for (const { domain, id, token } of domains) {
            const result = await checkDomainProof(domain, token);

            if (result === "unknown") {
                continue;
            }

            const change = await ctx.runMutation(internal.organization_security.domain_recheck.recordRecheck, { domainId: id, isProved: result === "found" });

            const owners = change?.owners ?? [];

            for (const { email: to, userId } of owners) {
                try {
                    // Not a reply to anyone: each owner is written to in the language stored for them.
                    const locale = (await storedLanguageOf(userId)) ?? DEFAULT_EMAIL_LOCALE;

                    await sendDomainProofMissing({ domain, isLapsed: change!.isLapsed, lapsesAt: change!.lapsesAt, locale, to });
                } catch (error) {
                    recheckLogger.error("A mail about a domain whose DNS record is gone could not be queued", { domainId: id, error });

                    // The week starts again tomorrow: a domain is not taken back over a warning nobody was sent.
                    if (!change!.isLapsed) {
                        await ctx.runMutation(internal.organization_security.domain_recheck.recordRecheck, { domainId: id, isProved: true });
                    }
                }
            }
        }

        if (continueCursor !== null) {
            await enqueueJob(internal.organization_security.domain_recheck.recheckDomains, { cursor: continueCursor }, { shardKey: ROOT_SHARD_KEY });
        }

        return null;
    });

/** Daily cron job (`crons.ts` PERIODIC_JOBS). */
export const startDomainRecheck = internalMutation
    .input({})
    .output(v.null())
    .mutation(async () => {
        await enqueueJob(internal.organization_security.domain_recheck.recheckDomains, {}, { shardKey: ROOT_SHARD_KEY });

        return null;
    });
