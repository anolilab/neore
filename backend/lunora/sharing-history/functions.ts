/**
 * Reading the sharing history: one query with four views.
 *
 * `mine` and `thread` read through the guarded `ctx.db`, so the table's own policy (actor, subject or owner) decides. `organization`
 * and `project` are wider than that policy, so each proves the role first and only then reads past it: the owner of the ACTIVE
 * organization, and the owner of the project. A per-person thread grant carries no organization key, so no organization view holds one.
 *
 * Rows are built field by field: names are resolved now (never stored), an erased account is "deleted", and a chat's title is only the
 * one the viewer can still read.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { readUserProfiles } from "../chat/lib/thread-participants";
import { DELETED_USER_MARKER } from "../gdpr/constants";
import { authQuery, rateLimit } from "../lib/crpc";
import { systemDb } from "../lib/rls/scope";
import { MAX_LENGTH } from "../lib/validators";
import { mayEditProject } from "../projects/edit-access";
import { readableProject } from "../projects/functions";
import { SHARING_EVENT_KINDS, SYSTEM_ACTOR } from "./events";
import { HISTORY_PAGE, readHistoryPage } from "./page";
import { readableChatTitles } from "./titles";

export const listSharingHistory = authQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        itemKind: v.optional(v.union(v.literal("thread"), v.literal("skill"), v.literal("ruleFile"))),
        kind: v.optional(v.string().max(MAX_LENGTH.short)),
        limit: v.optional(v.number()),
        /** Only events this person did or is the subject of. */
        personId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The `project` view's project. */
        projectId: v.optional(v.id("projects")),
        /** The `thread` view's chat. */
        threadId: v.optional(v.id("threads")),
        view: v.union(v.literal("mine"), v.literal("organization"), v.literal("project"), v.literal("thread")),
    })
    .use(rateLimit("library/read"))
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            page: v.array(
                v.object({
                    actor: v.object({
                        name: v.optional(v.string()),
                        type: v.union(v.literal("deleted"), v.literal("person"), v.literal("system"), v.literal("you")),
                    }),
                    at: v.number(),
                    id: v.string(),
                    itemId: v.string(),
                    itemKind: v.union(v.literal("thread"), v.literal("skill"), v.literal("ruleFile")),
                    itemTitle: v.optional(v.string()),
                    kind: v.string(),
                    levelFrom: v.optional(v.string()),
                    levelTo: v.optional(v.string()),
                    subject: v.optional(
                        v.object({
                            name: v.optional(v.string()),
                            type: v.union(v.literal("deleted"), v.literal("person"), v.literal("system"), v.literal("you")),
                        }),
                    ),
                    viaAdmin: v.optional(v.boolean()),
                }),
            ),
        }),
    )
    .query(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const filters: object[] = [];

        if (args.kind !== undefined) {
            if (!(SHARING_EVENT_KINDS as ReadonlyArray<string>).includes(args.kind)) {
                throw new LunoraError("BAD_REQUEST", "Unknown kind of event");
            }

            filters.push({ kind: args.kind });
        }

        if (args.itemKind !== undefined) {
            filters.push({ itemKind: args.itemKind });
        }

        if (args.personId !== undefined) {
            filters.push({ OR: [{ actorId: args.personId }, { subjectId: args.personId }] });
        }

        // Which indexes to read, and whether the caller's role lets the read go past the table's policy.
        const resolveView = async (): Promise<{ db: typeof context.db; sources: object[] }> => {
            switch (args.view) {
                case "mine": {
                    return { db: context.db, sources: [{ actorId: userId }, { subjectId: userId }, { ownerId: userId }] };
                }
                case "organization": {
                    const organization = context.user.activeOrganization;

                    // The session's role is cached; a member removed or demoted a moment ago must not read on it.
                    const member = organization?.role === "owner" ? await getMemberByOrganizationAndUser(context, organization.id, userId, "primary") : null;

                    if (!organization || member?.role !== "owner") {
                        throw new LunoraError("FORBIDDEN", "Only organization owners can read the organization's sharing history");
                    }

                    return { db: systemDb(context), sources: [{ organizationId: organization.id }] };
                }
                case "project": {
                    const project = args.projectId === undefined ? null : await readableProject(context, args.projectId, userId, { primary: true });

                    if (!project || !mayEditProject(project, userId)) {
                        throw new LunoraError("NOT_FOUND", "Project not found");
                    }

                    return { db: systemDb(context), sources: [{ projectId: project._id }] };
                }
                default: {
                    if (args.threadId === undefined) {
                        throw new LunoraError("BAD_REQUEST", "A chat is needed for this view");
                    }

                    return { db: context.db, sources: [{ itemId: args.threadId, itemKind: "thread" }] };
                }
            }
        };
        const { db, sources } = await resolveView();

        const limit = Math.min(HISTORY_PAGE, Math.max(1, Math.floor(args.limit ?? HISTORY_PAGE) || HISTORY_PAGE));
        const { continueCursor, rows } = await readHistoryPage(db, { cursor: args.cursor ?? null, filters, limit, sources });

        const named = (id: string): boolean => id !== userId && id !== SYSTEM_ACTOR && id !== DELETED_USER_MARKER;
        const profiles = await readUserProfiles({ db: systemDb(context) }, [
            ...new Set(rows.flatMap((row) => [row.actorId, ...(row.subjectId === undefined ? [] : [row.subjectId])]).filter((id) => named(id))),
        ]);
        const person = (id: string) => {
            if (id === userId) {
                return { type: "you" as const };
            }

            if (id === SYSTEM_ACTOR) {
                return { type: "system" as const };
            }

            const profile = id === DELETED_USER_MARKER ? undefined : profiles.get(id);

            return profile === undefined ? { type: "deleted" as const } : { name: profile.name, type: "person" as const };
        };
        const titles = await readableChatTitles(
            context,
            { activeOrganizationId: context.user.activeOrganization?.id, now: context.now, userId },
            rows.filter((row) => row.itemKind === "thread").map((row) => row.itemId as Id<"threads">),
        );

        return {
            continueCursor,
            page: rows.map((row) => {
                const title = row.itemKind === "thread" ? titles.get(row.itemId) : undefined;

                return {
                    actor: person(row.actorId),
                    at: row.at,
                    id: row._id,
                    itemId: row.itemId,
                    itemKind: row.itemKind,
                    kind: row.kind,
                    ...(title !== undefined && { itemTitle: title }),
                    ...(row.levelFrom !== undefined && { levelFrom: row.levelFrom }),
                    ...(row.levelTo !== undefined && { levelTo: row.levelTo }),
                    ...(row.subjectId !== undefined && { subject: person(row.subjectId) }),
                    ...(row.viaAdmin === true && { viaAdmin: true }),
                };
            }),
        };
    });
