/**
 * Reading and exporting an organization's audit log. Owners only: each procedure proves the role on the primary and then reads by the
 * ACTIVE organization's index, never an id from args. Names are looked up now and never stored, so an erased account reads as deleted.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { requireTeamPlan } from "../billing/team-plan";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import type { SessionUser } from "../lib/auth-types";
import { authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { AUDIT_KINDS, AUDIT_SUPPORT_ACTOR, AUDIT_SYSTEM_ACTOR, isAuditGroup } from "./audit-kinds";
import { recordAuditEvent } from "./audit-record";

/** Rows of one page on the screen, and of one page of an export. */
export const AUDIT_PAGE = 50;
export const AUDIT_EXPORT_PAGE = 200;

type AuditRow = Doc<"organizationAuditEvents">;

const requireOwner = async (ctx: Pick<QueryCtx, "db"> & { user: SessionUser }): Promise<string> => {
    const organization = ctx.user.activeOrganization;
    // The session's role is cached; a member removed or demoted a moment ago must not read on it.
    const member = organization ? await getMemberByOrganizationAndUser(ctx as never, organization.id, ctx.user.userId, "primary") : null;

    if (!organization || member?.role !== "owner") {
        throw new LunoraError("FORBIDDEN", "Only organization owners can read the audit log");
    }

    // After the role: a member who may not read learns nothing of the plan. Reading and exporting need Team; recording never does (`audit-record.ts`).
    await requireTeamPlan(ctx, organization.id);

    return organization.id;
};

const decodeCursor = (cursor: string): { at: number; id: string } => {
    const split = cursor.indexOf(":");
    const at = Number(cursor.slice(0, split));
    const id = cursor.slice(split + 1);

    if (split < 1 || !Number.isFinite(at) || id.length === 0) {
        throw new LunoraError("BAD_REQUEST", "Invalid cursor");
    }

    return { at, id };
};

interface AuditFilters {
    after?: number;
    before?: number;
    group?: string;
    personId?: string;
}

/** Newest first in one total order `(at, _id)`, so no row is repeated or skipped however many share a time. */
const readPage = async (
    ctx: Pick<QueryCtx, "db">,
    organizationId: string,
    { cursor, filters, limit }: { cursor: string | null; filters: AuditFilters; limit: number },
): Promise<{ continueCursor: string | null; rows: AuditRow[] }> => {
    const conditions: object[] = [{ organizationId }];

    if (filters.group !== undefined) {
        if (!isAuditGroup(filters.group)) {
            throw new LunoraError("BAD_REQUEST", "Unknown group of events");
        }

        conditions.push({ kind: { in: [...AUDIT_KINDS[filters.group]] } });
    }

    if (filters.personId !== undefined) {
        conditions.push({ OR: [{ actorId: filters.personId }, { subjectId: filters.personId }] });
    }

    if (filters.after !== undefined) {
        conditions.push({ at: { gte: filters.after } });
    }

    if (filters.before !== undefined) {
        conditions.push({ at: { lt: filters.before } });
    }

    if (cursor !== null) {
        const bound = decodeCursor(cursor);

        conditions.push({ OR: [{ at: { lt: bound.at } }, { _id: { lt: bound.id }, at: bound.at }] });
    }

    const { page } = await systemDb(ctx).organizationAuditEvents.findMany({
        consistency: "primary",
        // One past the page, so an answer can say whether there is more.
        limit: limit + 1,
        orderBy: [{ at: "desc" }, { _id: "desc" }],
        where: { AND: conditions } as never,
    });
    const rows = page.slice(0, limit);
    const last = rows.at(-1);

    return { continueCursor: page.length > limit && last !== undefined ? `${String(last.at)}:${last._id}` : null, rows };
};

const PERSONLESS: ReadonlySet<string> = new Set([AUDIT_SUPPORT_ACTOR, AUDIT_SYSTEM_ACTOR, DELETED_USER_MARKER]);

const vParty = v.object({
    email: v.optional(v.string()),
    id: v.optional(v.string()),
    name: v.optional(v.string()),
    type: v.union(v.literal("deleted"), v.literal("person"), v.literal("support"), v.literal("system")),
});

type Party = { email?: string; id?: string; name?: string; type: "deleted" | "person" | "support" | "system" };

/** The people named on a page, and the address an invitation went to (its row outlives the answer to it). */
const readNames = async (ctx: Pick<QueryCtx, "db">, organizationId: string, rows: ReadonlyArray<AuditRow>) => {
    const db = systemDb(ctx);
    const personIds = [...new Set(rows.flatMap((row) => [row.actorId, row.subjectId]))].filter((id): id is string => id !== undefined && !PERSONLESS.has(id));
    const invitationIds = [...new Set(rows.filter((row) => row.kind.startsWith("invitation.") && row.itemId !== undefined).map((row) => row.itemId!))];
    const [people, invitations] = await Promise.all([
        personIds.length === 0
            ? []
            : db.user
                  .findMany({ limit: personIds.length, where: { _id: { in: personIds.map((id) => ctx.db.asId("user", id)) } } })
                  .then((result) => result.page),
        invitationIds.length === 0
            ? []
            : db.invitation
                  .findMany({ limit: invitationIds.length, where: { _id: { in: invitationIds.map((id) => ctx.db.asId("invitation", id)) }, organizationId } })
                  .then((result) => result.page),
    ]);

    return {
        invited: new Map(invitations.map((row) => [row._id as string, row.email])),
        people: new Map(people.map((user) => [user._id as string, { email: user.email, name: user.name }])),
    };
};

const partyOf = (id: string, people: ReadonlyMap<string, { email: string; name: string }>): Party => {
    if (id === AUDIT_SUPPORT_ACTOR || id === AUDIT_SYSTEM_ACTOR) {
        return { type: id };
    }

    const person = people.get(id);

    return person ? { email: person.email, id, name: person.name, type: "person" } : { type: "deleted" };
};

const vAuditEntry = v.object({
    actor: vParty,
    at: v.number(),
    from: v.optional(v.string()),
    id: v.string(),
    /** The address an invitation was sent to. */
    invited: v.optional(v.string()),
    itemId: v.optional(v.string()),
    kind: v.string(),
    subject: v.optional(vParty),
    to: v.optional(v.string()),
    viaSupport: v.optional(v.boolean()),
});

const entriesOf = async (ctx: Pick<QueryCtx, "db">, organizationId: string, rows: ReadonlyArray<AuditRow>) => {
    const { invited, people } = await readNames(ctx, organizationId, rows);

    return rows.map((row) => {
        const address = row.itemId === undefined ? undefined : invited.get(row.itemId);

        return {
            actor: partyOf(row.actorId, people),
            at: row.at,
            id: row._id as string,
            kind: row.kind,
            ...(row.from !== undefined && { from: row.from }),
            ...(address !== undefined && { invited: address }),
            ...(row.itemId !== undefined && { itemId: row.itemId }),
            ...(row.subjectId !== undefined && { subject: partyOf(row.subjectId, people) }),
            ...(row.to !== undefined && { to: row.to }),
            ...(row.viaSupport === true && { viaSupport: true }),
        };
    });
};

export const listAuditEvents = authQuery
    .input({
        after: v.optional(v.number()),
        before: v.optional(v.number()),
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        /** One group of kinds (`audit-kinds.ts`). */
        group: v.optional(v.string().max(MAX_LENGTH.short)),
        /** Only events this person did or that were done to them. */
        personId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .use(rateLimit("library/read"))
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), page: v.array(vAuditEntry) }))
    .query(async ({ args, ctx }) => {
        const organizationId = await requireOwner(ctx);
        const { cursor, ...filters } = args;
        const { continueCursor, rows } = await readPage(ctx, organizationId, { cursor: cursor ?? null, filters, limit: AUDIT_PAGE });

        return { continueCursor, page: await entriesOf(ctx, organizationId, rows) };
    });

/** Before an export's first page: writes down that the log was taken out, and answers the moment it reaches to. */
export const startAuditExport = authMutation
    .use(refuseImpersonated("An audit log cannot be exported while impersonating"))
    .input({ format: v.union(v.literal("csv"), v.literal("json")) })
    .use(rateLimit("organization/security"))
    .output(v.object({ before: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const organizationId = await requireOwner(ctx);

        await recordAuditEvent(ctx, organizationId, {
            actorId: ctx.user.userId,
            kind: "audit_log.exported",
            to: args.format,
        });

        // The export's own row is not part of it, and events written while it runs do not move its pages.
        return { before: ctx.now };
    });

/** One page of an export: the same entries, more of them at a time. */
export const readAuditExportPage = authQuery
    .use(refuseImpersonated("An audit log cannot be exported while impersonating"))
    .input({ after: v.optional(v.number()), before: v.number(), cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()) })
    .use(rateLimit("organization/auditExport"))
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), page: v.array(vAuditEntry) }))
    .query(async ({ args, ctx }) => {
        const organizationId = await requireOwner(ctx);
        const { continueCursor, rows } = await readPage(ctx, organizationId, {
            cursor: args.cursor,
            filters: { after: args.after, before: args.before },
            limit: AUDIT_EXPORT_PAGE,
        });

        return { continueCursor, page: await entriesOf(ctx, organizationId, rows) };
    });
