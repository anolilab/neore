/**
 * Writing the audit log. An event is written for an organization only while its log is on (`organizationSecurity.auditLogSince`), so an
 * organization that never turned it on keeps nothing about its members.
 *
 * Ids and fixed words only: `detail` says which of a known set of things changed (a role, a field's name, a sign-in method), checked by
 * {@link isFixedWord}, so a caller that hands over text a person typed writes nothing of it.
 */
import { v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { isUniqueViolation } from "../lib/error-helpers";
import { logger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import type { AuditKind } from "./audit-kinds";
import { AUDIT_SUPPORT_ACTOR, AUDIT_SYSTEM_ACTOR } from "./audit-kinds";

const auditLogger = logger.scope("organization-audit");

export interface AuditEvent {
    /** Who did it: a user id, `system` or `support`. */
    actorId: string;
    /** What it became, and what it was, in fixed words. */
    from?: string;
    /** An invitation, team, key or computer, by id. */
    itemId?: string;
    kind: AuditKind;
    /** The member it was done to, when that is not the actor. */
    subjectId?: string;
    to?: string;
    /** An administrator of the installation did it as the actor. */
    viaSupport?: boolean;
}

/** One lower-case word or a few joined by `_`, `.`, `+`, `:` or `,`. Text a person typed does not pass, short of a single plain word. */
const FIXED_WORD = /^[a-z0-9][\w+,.:-]{0,252}$/iu;

export const isFixedWord = (value: string): boolean => FIXED_WORD.test(value);

const word = (field: "from" | "to", value: string | undefined): object => (value !== undefined && isFixedWord(value) ? { [field]: value } : {});

/** The insert, for a caller that already knows the log is on. `eventKey` admits one row per event and organization, so a repeated job adds none. */
export const insertAuditEvent = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    organizationId: string,
    event: AuditEvent,
    { at = ctx.now, eventKey = crypto.randomUUID() }: { at?: number; eventKey?: string } = {},
): Promise<void> => {
    try {
        await ctx.db.insert("organizationAuditEvents", {
            actorId: event.actorId,
            at,
            eventKey: `${eventKey}:${organizationId}`,
            kind: event.kind,
            organizationId,
            ...word("from", event.from),
            ...word("to", event.to),
            ...(event.itemId !== undefined && { itemId: event.itemId }),
            ...(event.subjectId !== undefined && event.subjectId !== event.actorId && { subjectId: event.subjectId }),
            ...(event.viaSupport === true && { viaSupport: true }),
        });
    } catch (error) {
        if (!isUniqueViolation(error)) {
            throw error;
        }
    }
};

/** Logs one event of a person is written to from a mutation, which shares its D1 statements with the work it records. */
const ORGANIZATIONS_PER_EVENT = 10;

const isAuditing = async (ctx: Pick<MutationCtx, "db">, organizationId: string): Promise<boolean> => {
    const row = await ctx.db.organizationSecurity.findFirst({ consistency: "primary", where: { organizationId } });

    return row?.auditLogSince !== undefined;
};

/**
 * Records an event of one organization from a mutation, after its effect. Never throws: the effect stands whether or not it could be
 * written down, and a failure is logged.
 */
export const recordAuditEvent = async (ctx: Pick<MutationCtx, "db" | "now">, organizationId: string, event: AuditEvent, eventKey?: string): Promise<void> => {
    try {
        if (await isAuditing(ctx, organizationId)) {
            await insertAuditEvent(ctx, organizationId, event, eventKey === undefined ? {} : { eventKey });
        }
    } catch (error) {
        auditLogger.error("audit.event_write_failed", { error, kind: event.kind, organizationId });
    }
};

/** Records something a person did to their own account in the log of every organization they are in that keeps one. Never throws. */
export const recordAccountAuditEvent = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    userId: string,
    event: AuditEvent,
    /** Names the event itself, so a mutation that is run again (its shard writes rolled back, this D1 row not) writes it once. */
    eventKey?: string,
): Promise<void> => {
    try {
        const { page: memberships } = await ctx.db.member.findMany({ consistency: "primary", where: { userId } });

        if (memberships.length === 0) {
            return;
        }

        const { page: kept } = await ctx.db.organizationSecurity.findMany({
            consistency: "primary",
            limit: ORGANIZATIONS_PER_EVENT,
            where: { auditLogSince: { gt: 0 }, organizationId: { in: memberships.map((membership) => membership.organizationId) } },
        });

        for (const { organizationId } of kept) {
            await insertAuditEvent(ctx, organizationId, event, eventKey === undefined ? {} : { eventKey });
        }
    } catch (error) {
        auditLogger.error("audit.event_write_failed", { error, kind: event.kind });
    }
};

const PERSONLESS: ReadonlySet<string> = new Set([AUDIT_SUPPORT_ACTOR, AUDIT_SYSTEM_ACTOR, DELETED_USER_MARKER]);

/** The event with the marker in place of an account that is gone: a job that runs late must not bring back an id the erasure took out. */
const withoutErased = async (ctx: Pick<MutationCtx, "db">, event: AuditEvent): Promise<AuditEvent> => {
    const ids = [event.actorId, event.subjectId].filter((id): id is string => id !== undefined && !PERSONLESS.has(id));
    const { page } = await ctx.db.user.findMany({
        consistency: "primary",
        limit: 2,
        where: { _id: { in: ids.map((id) => ctx.db.asId("user", id)) } },
    });
    const known = new Set([...PERSONLESS, ...page.map((user) => user._id as string)]);
    const keep = (id: string): string => (known.has(id) ? id : DELETED_USER_MARKER);

    return { ...event, actorId: keep(event.actorId), ...(event.subjectId !== undefined && { subjectId: keep(event.subjectId) }) };
};

/**
 * The job behind better-auth's routes (`auth/organization-audit.ts`), which have no `ctx.db`. The organizations were chosen when the
 * event happened (a member who left is no longer one now); whether each still keeps a log is read again.
 */
export const writeAuditEvents = internalMutation
    .input({
        actorId: v.string().max(MAX_LENGTH.id),
        at: v.number(),
        eventKey: v.string().max(MAX_LENGTH.id),
        from: v.optional(v.string().max(MAX_LENGTH.short)),
        itemId: v.optional(v.string().max(MAX_LENGTH.id)),
        kind: v.string().max(MAX_LENGTH.short),
        organizationIds: v.array(v.string().max(MAX_LENGTH.id)),
        subjectId: v.optional(v.string().max(MAX_LENGTH.id)),
        to: v.optional(v.string().max(MAX_LENGTH.short)),
        viaSupport: v.optional(v.boolean()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { at, eventKey, organizationIds, ...event } = args;

        const named = await withoutErased(ctx, event as AuditEvent);

        for (const organizationId of organizationIds) {
            if (await isAuditing(ctx, organizationId)) {
                await insertAuditEvent(ctx, organizationId, named, { at, eventKey });
            }
        }

        return null;
    });
