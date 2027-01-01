import { MODEL_LOOKUP } from "@neore/ai/models";
import { v } from "lunorash/server";
import { LunoraError } from "lunorash/server";

import { internal } from "../_generated/internal";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx as MutationContext } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { ActionCache } from "../lib/action-cache";
import { authAction, authMutation, authQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { omit } from "../lib/collections";
import { recordSharingEventAfterWrite, viaAdminOf } from "../sharing-history/record";
import { canReadSkill, canSuggestSkill, canWriteSkill, changesSkillTools, isSkillOwner, sameSkillValue, skillAccessLevel, skillVisibility } from "./access";
import { getSkillsCacheGeneration, invalidateSkillsCache, SKILLS_CACHE_NAME } from "./cache";
import { FREE_SKILL_LIMIT } from "./constants";
import { getEnabledSkillsForSystemPrompt } from "./executor";
import { readSkillsByIds } from "./read-by-ids";
import { queuedSkillSettings } from "./slash-command";
import { getToolRegistry } from "./jit-tool-loader";
import type { ListedSkill } from "./listing";
import { idGroups, readSkillPages, SKILLS_PAGE } from "./listing";
import { deleteUserHistoryPage } from "./gdpr";
import { deleteSkillRatings } from "./rating-cascade";
import { ensureSlugUnique, validateSlug, vSkillConfigInput } from "./validators";
import { insertSkill, skillCreateFields } from "./create-skill";
import { scheduleObjectDeletion } from "../lib/storage-cleanup";
import { assertJsonWithinLimit, MAX_LENGTH, vJsonValue } from "../lib/validators";
import { callerSessionNotOwn } from "../auth/lib/caller-session";

/**
 * Throws NOT_FOUND — not FORBIDDEN — for a skill the caller may not read, so a
 * probe cannot tell a private skill from a missing one.
 */
const assertSkillReadable = async (
    context: MutationContext,
    skillId: Id<"skills">,
    userId: string,
    organizationId?: string | null,
    consistency?: "primary",
): Promise<Doc<"skills">> => {
    const skill = await context.db.skills.findFirst({ where: { _id: skillId }, ...(consistency && { consistency }) });

    if (!skill || !canReadSkill(skill, { organizationId, userId })) {
        throw new LunoraError("NOT_FOUND", "Skill not found");
    }

    return skill;
};

/**
 * The tool names a skill may add or disable, for the skill editor.
 */
export const getAvailableSkillTools = authQuery
    .input({})
    .output(v.array(v.object({ category: v.string(), description: v.string(), name: v.string() })))
    .query(() => getToolRegistry());

export const getSkillsByUserInternal = internalQuery
    .input({
        cursor: v.optional(v.string()),
        userId: v.string(),
    })
    .query(async ({ args: { cursor, userId }, ctx: context }) => {
        const { continueCursor, isDone, page } = await context.db.skills.findMany({ cursor, limit: SKILLS_PAGE, where: { userId } });

        return { continueCursor: continueCursor ?? null, isDone, rows: page };
    });

export const getUserSkillsStateInternal = internalQuery
    .input({
        userId: v.string(),
    })
    .query(async ({ args: { userId }, ctx: context }) => {
        const userSkillsEntries = await context.db
            .query("userSkills")
            .withIndex("by_user_and_skill", (query) => query.eq("userId", userId))
            .collect();

        return userSkillsEntries;
    });

export const getSkillsByOrganizationInternal = internalQuery
    .input({
        cursor: v.optional(v.string()),
        organizationId: v.string(),
    })
    .query(async ({ args: { cursor, organizationId }, ctx: context }) => {
        const { continueCursor, isDone, page } = await context.db.skills.findMany({ cursor, limit: SKILLS_PAGE, where: { organizationId } });

        return { continueCursor: continueCursor ?? null, isDone, rows: page };
    });

export const getSkillsByIdsInternal = internalQuery
    .input({
        skillIds: v.array(v.id("skills")),
    })
    .query(async ({ args: { skillIds }, ctx: context }) => {
        const skills = await readSkillsByIds(context, skillIds);

        return skills.filter((skill): skill is Doc<"skills"> => skill !== null);
    });

/** The plugin fields only the owner of a skill reads (`getSkill` leaves them out for anyone else). */
const PLUGIN_ONLY_FIELDS = ["pluginInstallId", "pluginMarker", "pluginSetAsideAt", "pluginSetAsideSlug"] as const;

export const calculateSkills = internalAction
    .input({
        category: v.optional(v.union(v.string(), v.null())),
        // Part of the cache key only; the list itself does not depend on it.
        generation: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string(), v.null())),
        organizationRole: v.optional(v.union(v.string(), v.null())),
        sortBy: v.optional(v.union(v.literal("recent"), v.literal("mostUsed"), v.literal("alphabetical"))),
        userId: v.string(),
    })
    .action(async ({ args: { category, organizationId, organizationRole, sortBy = "recent", userId }, ctx: context }) => {
        // Fetch user and organization skills in parallel using internal queries, each page by page
        const [userSkills, organizationSkills, userSkillsState] = await Promise.all([
            readSkillPages((cursor) => context.runQuery(internal.skills.functions.getSkillsByUserInternal, { cursor, userId })),
            organizationId
                ? readSkillPages((cursor) => context.runQuery(internal.skills.functions.getSkillsByOrganizationInternal, { cursor, organizationId }))
                : Promise.resolve([]),
            // Fetch userSkills entries to get enabled state
            context.runQuery(internal.skills.functions.getUserSkillsStateInternal, {
                userId,
            }),
        ]);

        // Combine and deduplicate. An organization's skills carry its id even when
        // private, so only the ones actually shared with it are listed here.
        const sharedOrganizationSkills = organizationSkills.filter((skill) => canReadSkill(skill, { organizationId, userId }));
        const listedIds = new Set<string>([...userSkills, ...sharedOrganizationSkills].map((skill) => skill._id as string));

        // Marketplace skills the user installed: another user's skill, reached only
        // through a `userSkills` row. Re-checked, because the owner may have made
        // it private since it was installed.
        const installedIds = userSkillsState.map((entry) => entry.skillId).filter((skillId) => !listedIds.has(skillId as string));
        const installedGroups = await Promise.all(
            idGroups(installedIds).map((skillIds) => context.runQuery(internal.skills.functions.getSkillsByIdsInternal, { skillIds })),
        );
        const installedCandidates = installedGroups.flat();
        const installedSkills = installedCandidates.filter((skill) => skill.userId !== userId && canReadSkill(skill, { organizationId, userId }));
        const installedSet = new Set(installedSkills.map((skill) => skill._id as string));

        const allSkills = [...userSkills, ...sharedOrganizationSkills, ...installedSkills];
        const uniqueSkills = allSkills.filter((skill, index, self) => index === self.findIndex((s) => s._id === skill._id));

        // Create a map of skillId -> enabled state
        const enabledStateMap = new Map(userSkillsState.map((us) => [us.skillId, us.enabled]));

        // Filter by category if requested
        const filteredSkills = category ? uniqueSkills.filter((skill) => skill.category === category) : uniqueSkills;

        // Sort based on sortBy parameter
        filteredSkills.sort((a, b) => {
            switch (sortBy) {
                case "alphabetical": {
                    return a.name.localeCompare(b.name);
                }
                case "mostUsed": {
                    // Would need to join with skillStats - for now sort by creation time
                    return b._creationTime - a._creationTime;
                }
                default: {
                    return b._creationTime - a._creationTime;
                }
            }
        });

        // Add enabled state to each skill
        return filteredSkills.map((skill) => {
            return {
                // Another person's skill (installed or organization-shared) carries no plugin install ids, as `getSkill` returns it.
                ...(isSkillOwner(skill, { userId }) ? skill : omit(skill, PLUGIN_ONLY_FIELDS)),
                // Owner, or an admin of the organization it is shared with.
                canEdit: canWriteSkill(skill, { organizationId, organizationRole, userId }),
                // At level `suggest`, for a member who cannot edit it.
                canSuggest: canSuggestSkill(skill, { organizationId, organizationRole, userId }),
                // No `userSkills` row: off, own skill or not. The chat run reads the
                // same rows, and sharing a skill never puts it into a prompt unasked.
                enabled: enabledStateMap.get(skill._id) === true,
                // Installed from the marketplace: not editable here, fork to change it.
                isInstalled: installedSet.has(skill._id as string),
            };
        });
    });

/**
 * Get all skills for the current user
 * Uses ActionCache for efficient caching (30 second TTL)
 */
export const getSkills = authAction
    .use(rateLimit("library/read"))
    .input({
        category: v.optional(v.string().max(MAX_LENGTH.short)),
        /** Skips the 30-second cache: a read that follows a change (a live frame, a reconnect) must see it, not the list from before. */
        fresh: v.optional(v.boolean()),
        sortBy: v.optional(v.union(v.literal("recent"), v.literal("mostUsed"), v.literal("alphabetical"))),
    })
    .action(async ({ args: { category, fresh, sortBy = "recent" }, ctx }): Promise<ListedSkill[]> => {
        const { userId } = ctx.user;

        // Handle anonymous users - return empty array if no userId
        if (!userId) {
            return [];
        }

        const organizationId = ctx.user.activeOrganization?.id;

        // Result type named — `new ActionCache(...)` without one defaults to
        // `unknown`, and `cache.fetch` then cannot satisfy the declared output.
        const cache = new ActionCache<
            {
                category: string | null;
                generation: string;
                organizationId: string | null;
                organizationRole: string | null;
                sortBy?: "alphabetical" | "mostUsed" | "recent";
                userId: string;
            },
            ListedSkill[]
        >(undefined, {
            action: internal.skills.functions.calculateSkills,
            name: SKILLS_CACHE_NAME,
            ttl: 30 * 1000, // 30 seconds
        });

        const listArgs = {
            category: category ?? null,
            organizationId: organizationId ?? null,
            organizationRole: ctx.user.activeOrganization?.role ?? null,
            sortBy,
            userId,
        };
        // A fresh read does not use the cache, so it does not ask for the cache's generation either.
        const skills =
            fresh === true
                ? await ctx.runAction(internal.skills.functions.calculateSkills, listArgs)
                : await cache.fetch(ctx, {
                      ...listArgs,
                      // Keyed on the user's generation, so a write invalidates every
                      // combination of the other args at once (see `skills/cache.ts`).
                      generation: await getSkillsCacheGeneration(ctx, userId),
                  });

        ctx.log.event("skills.list", { count: skills.length, hasCategory: category !== undefined, sortBy });

        return skills;
    });

/**
 * What the skill a queued message will invoke replaces in its own model and search mode, resolved the way the run resolves
 * it (`resolveSkillsForRun`): the caller's own skill first, then an installed or organization-shared one, and the unsaved
 * test-drive draft attached to the thread when no saved skill matches (or when the message names none). Only the model and
 * search mode come back, never the skill's instructions.
 */
export const getQueuedSkillSettings = authAction
    .use(rateLimit("library/read"))
    .input({ slug: v.optional(v.string().max(MAX_LENGTH.short)), threadId: v.string().max(MAX_LENGTH.short) })
    .output(v.object({ modelId: v.optional(v.string()), searchMode: v.optional(v.string()) }))
    .action(async ({ args: { slug, threadId }, ctx }) => {
        const { userId } = ctx.user;

        if (!userId) {
            return {};
        }

        const resolved = await ctx.runQuery(internal.skills.executor.resolveSkillsForRun, {
            botThreadId: threadId,
            organizationId: ctx.user.activeOrganization?.id,
            rawArgs: "",
            skillSlug: slug,
            threadId,
            userId,
        });

        return queuedSkillSettings(resolved.invocation?.config, (id) => MODEL_LOOKUP.get(id), false);
    });

/**
 * Get a single skill by ID with userSkills state and stats
 */
export const getSkill = authQuery
    .input({
        skillId: v.id("skills"),
    })
    .query(
        async ({
            args: { skillId },
            ctx,
        }): Promise<
            | (Doc<"skills"> & { enabled?: boolean; isOwner: true; stats?: Doc<"skillStats"> })
            | (Omit<Doc<"skills">, "organizationId" | "pluginInstallId" | "pluginMarker" | "pluginSetAsideAt" | "pluginSetAsideSlug" | "source" | "userId"> & {
                  enabled?: boolean;
                  isOwner: false;
                  stats?: Doc<"skillStats">;
              })
            | null
        > => {
            const { userId } = ctx.user;
            const organizationId = ctx.user.activeOrganization?.id;

            const skill = await ctx.db.skills.findFirst({ where: { _id: skillId as Id<"skills"> } });

            if (!skill) {
                return null;
            }

            if (!canReadSkill(skill, { organizationId, userId })) {
                throw new LunoraError("FORBIDDEN", "Not authorized to view this skill");
            }

            // Get userSkills state and stats in parallel
            const [userSkill, stats] = await Promise.all([
                ctx.db
                    .query("userSkills")
                    .withIndex("by_user_and_skill", (query) => query.eq("userId", userId).eq("skillId", skillId))
                    .first(),
                ctx.db.skillStats.findFirst({ where: { skillId } }),
            ]);

            // A reader who is not the owner (a public or org-shared skill) gets the
            // skill without who owns it, which org it lives in, or where it came from
            // (a GitHub source can name a private repository) — the same line the
            // marketplace projection draws.
            if (!isSkillOwner(skill, { userId })) {
                return {
                    ...omit(skill, ["organizationId", "pluginInstallId", "pluginMarker", "pluginSetAsideAt", "pluginSetAsideSlug", "source", "userId"]),
                    enabled: userSkill?.enabled,
                    isOwner: false,
                    stats: stats ?? undefined,
                };
            }

            return {
                ...skill,
                enabled: userSkill?.enabled,
                isOwner: true,
                stats: stats ?? undefined,
            };
        },
    );

/**
 * Get enabled skills metadata for system prompt (Level 1)
 * Returns only name, slug, description for minimal token overhead
 */
export const getEnabledSkillsMetadata = authQuery
    .input({})
    .output(v.array(v.object({ description: v.string(), name: v.string(), slug: v.string() })))
    .query(async ({ ctx }): Promise<{ description: string; name: string; slug: string }[]> => {
        const { userId } = ctx.user;

        if (!userId) {
            return [];
        }

        // One implementation with the chat pipeline, so this preview cannot drift
        // from what the model is actually shown.
        return await getEnabledSkillsForSystemPrompt(ctx, userId, ctx.user.activeOrganization?.id);
    });

/**
 * Create a new skill
 */
export const createSkill = authMutation
    .use(rateLimit("skills/create"))
    .input({ ...skillCreateFields })
    .output(v.id("skills"))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const activeOrganizationId = ctx.user.activeOrganization?.id;
        const skillId = await insertSkill(
            ctx,
            {
                activeOrganizationId,
                isPremium: ctx.user.plan === "premium" || ctx.user.isAdmin === true,
                // An admin acting as the owner, or a browser extension's grant: the text is not the owner's own.
                othersWrote: await callerSessionNotOwn(ctx),
                userId,
            },
            args,
        );
        // `insertSkill` refused any other organization than the active one.
        const organizationId = args.organizationId || activeOrganizationId;

        if (args.visibility === "organization" && organizationId) {
            await recordSharingEventAfterWrite(ctx, {
                actorId: userId,
                itemId: skillId,
                itemKind: "skill",
                kind: "skill.shared",
                organizationId,
                ownerId: userId,
                viaAdmin: viaAdminOf(ctx.user),
            });
        }

        return skillId;
    });

/**
 * Update an existing skill
 */
export const updateSkill = authMutation
    .use(rateLimit("skills/update"))
    .input({
        /** The `updatedAt` of the row the editor opened. A save over a newer row is refused. */
        baseUpdatedAt: v.optional(v.number()),
        category: v.optional(v.string().max(MAX_LENGTH.short)),
        changeType: v.optional(v.union(v.literal("manual"), v.literal("import"), v.literal("restored"))),
        config: v.optional(vSkillConfigInput),
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        icon: v.optional(v.string().max(MAX_LENGTH.url)),
        instructions: v.optional(v.string().max(MAX_LENGTH.document)),
        name: v.optional(v.string().max(MAX_LENGTH.short)),
        note: v.optional(v.string().max(MAX_LENGTH.long)),
        skillId: v.id("skills"),
        slug: v.optional(v.string().max(MAX_LENGTH.short)),
        tags: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        variables: v.optional(
            v.array(
                v.object({
                    defaultValue: v.optional(v.string().max(MAX_LENGTH.document)),
                    description: v.optional(v.string().max(MAX_LENGTH.long)),
                    name: v.string().check((s) => s.length > 0, { message: "Variable name is required", schema: { minLength: 1 } }),
                    required: v.optional(v.boolean()),
                }),
            ),
        ),
        version: v.optional(v.string().max(MAX_LENGTH.short)),
        visibility: v.optional(v.union(v.literal("private"), v.literal("organization"), v.literal("public"))),
    })
    .output(v.id("skills"))
    .mutation(
        async ({
            args: {
                baseUpdatedAt,
                category,
                changeType,
                config,
                description,
                icon,
                instructions,
                name,
                note,
                skillId,
                slug,
                tags,
                variables,
                version,
                visibility,
            },
            ctx,
        }) => {
            const { userId } = ctx.user;
            const organizationId = ctx.user.activeOrganization?.id;
            const { now } = ctx;

            // On the primary: a level the owner just took back must not be read as still set, and the version guard below must not
            // be taken on a replica's older row.
            const existing = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skillId as Id<"skills"> } });

            if (!existing) {
                throw new LunoraError("NOT_FOUND", "Skill not found");
            }

            if (!canWriteSkill(existing, { organizationId, organizationRole: ctx.user.activeOrganization?.role, userId })) {
                throw new LunoraError("FORBIDDEN", "Not authorized to update this skill");
            }

            const isOwner = isSkillOwner(existing, { organizationId, userId });

            // Re-scoping (e.g. publishing to the marketplace) is the owner's decision alone.
            if (visibility !== undefined && visibility !== existing.visibility && !isOwner) {
                throw new LunoraError("FORBIDDEN", "Only the owner can change a skill's visibility");
            }

            // At level `edit` nobody reviews a write, so which tools the skill has stays the owner's.
            if (!isOwner && config !== undefined && skillAccessLevel(existing) === "edit" && changesSkillTools(existing.config, config)) {
                throw new LunoraError("FORBIDDEN", "Only the owner can change which tools this skill uses");
            }

            // A form holds the whole skill, so saving one opened before someone else's save would put their old text back.
            if (baseUpdatedAt !== undefined && baseUpdatedAt !== existing.updatedAt) {
                throw new LunoraError("CONFLICT", "The skill changed since you opened it. Close the editor and open it again.");
            }

            // Validate slug if changing
            if (slug !== undefined && slug !== existing.slug) {
                const slugValidation = validateSlug(slug);

                if (!slugValidation.valid) {
                    throw new LunoraError("BAD_REQUEST", slugValidation.errors.join(", "));
                }

                await ensureSlugUnique(ctx, existing.userId, slug, skillId);
            }

            // Check if content changed for history
            const isInstructionsChanged = instructions !== undefined && instructions !== existing.instructions;
            const isVariablesChanged = variables !== undefined && JSON.stringify(variables) !== JSON.stringify(existing.variables);
            const isConfigChanged = config !== undefined && JSON.stringify(config) !== JSON.stringify(existing.config);
            const shouldSaveHistory = isInstructionsChanged || isVariablesChanged || isConfigChanged;
            const newVersion = (existing.currentVersion || 1) + (shouldSaveHistory ? 1 : 0);
            const writtenByOthersSession = await callerSessionNotOwn(ctx);

            const changes = {
                ...(category !== undefined && { category }),
                ...(config !== undefined && { config }),
                ...(shouldSaveHistory && { currentVersion: newVersion }),
                ...(description !== undefined && { description }),
                ...(icon !== undefined && { icon }),
                ...(instructions !== undefined && { instructions }),
                ...(name !== undefined && { name }),
                ...(slug !== undefined && { slug }),
                ...(tags !== undefined && { tags }),
                ...(variables !== undefined && { variables }),
                ...(version !== undefined && { version }),
                ...(visibility !== undefined && { visibility }),
                // A level belongs to one sharing: a skill shared again starts at the default. Written for a shared skill that has none too,
                // so a level being set right now is refused rather than kept for the next share.
                ...(visibility !== undefined &&
                    visibility !== "organization" &&
                    (existing.visibility === "organization" || existing.orgAccess !== undefined) && { orgAccess: "none" as const }),
                // Someone other than the owner writes it (an organization admin, a member at `edit`, an admin acting as the owner, a browser
                // extension's grant): its text holds their words from now on, shared or not, and runs read it as another's
                // (`executor.ts#skillsHoldOthersText`).
                ...((existing.userId !== userId || writtenByOthersSession) && existing.othersWroteAt === undefined && { othersWroteAt: now }),
                updatedAt: now,
            };

            // Before the row: the revision is this shard's write and rolls back with a refusal below, the skill row does not.
            if (shouldSaveHistory) {
                await ctx.db.insert("skillHistory", {
                    changeType: changeType || "manual",
                    config: config === undefined ? existing.config : config,
                    createdAt: now,
                    instructions: instructions === undefined ? existing.instructions : instructions,
                    note,
                    skillId,
                    userId,
                    variables: variables === undefined ? existing.variables : variables,
                    version: newVersion,
                });
            }

            // Guarded on the row read above: of two writes made against it, the second is refused, not lost. A save without a new
            // revision too, since it sends the config back and would undo a tool change made in between.
            const { applied } = await ctx.db.patchIf("skills", existing._id, {
                patch: changes,
                where: { currentVersion: existing.currentVersion ?? null, updatedAt: existing.updatedAt ?? null },
            });

            if (!applied) {
                throw new LunoraError("CONFLICT", "The skill changed while you were saving it. Try again.");
            }

            const event = {
                actorId: userId,
                itemId: skillId,
                itemKind: "skill" as const,
                organizationId: existing.organizationId,
                ownerId: existing.userId,
                viaAdmin: viaAdminOf(ctx.user),
            };
            const wasShared = skillVisibility(existing) === "organization";
            const isShared = skillVisibility({ visibility: visibility ?? existing.visibility }) === "organization";

            if (existing.organizationId && wasShared !== isShared) {
                await recordSharingEventAfterWrite(ctx, { ...event, kind: isShared ? "skill.shared" : "skill.unshared" });

                // A skill that left the organization takes no suggestion any more.
                if (!isShared) {
                    await runAfterWithRetry(
                        ctx.scheduler,
                        0,
                        internal.content_proposals.jobs.voidItemProposals,
                        { before: now, itemId: existing._id, kind: "skill" },
                        CLEANUP_RETRY,
                    );
                }
            }

            // By what the values say: a save that only rewrites a config's key order, or `[]` for none, edits nothing.
            const hasEdit = [
                [category, existing.category],
                [config, existing.config],
                [description, existing.description],
                [icon, existing.icon],
                [instructions, existing.instructions],
                [name, existing.name],
                [slug, existing.slug],
                [tags, existing.tags],
                [variables, existing.variables],
                [version, existing.version],
            ].some(([next, previous]) => next !== undefined && !sameSkillValue(next, previous));

            if (!isOwner && hasEdit) {
                await recordSharingEventAfterWrite(ctx, { ...event, kind: "skill.edited_by_other" });
            }

            // Invalidate cache — the owner's too, when an organization admin edited it.
            await invalidateSkillsCache(ctx, userId);

            if (existing.userId !== userId) {
                await invalidateSkillsCache(ctx, existing.userId);
            }

            ctx.log.event("skills.update", { crossOwner: existing.userId !== userId, skillId });

            return skillId;
        },
    );

/**
 * Sets what the other members of the organization may do with a skill shared with it. The owner alone, never for a skill a plugin
 * manages; `none` clears the level.
 */
export const setSkillOrgAccess = authMutation
    .use(refuseImpersonated("A skill's access level cannot be changed while impersonating"))
    .use(rateLimit("skills/update"))
    .input({
        access: v.union(v.literal("none"), v.literal("view"), v.literal("suggest"), v.literal("edit")),
        skillId: v.id("skills"),
    })
    .output(v.null())
    .mutation(async ({ args: { access, skillId }, ctx }) => {
        const { userId } = ctx.user;
        const organizationId = ctx.user.activeOrganization?.id;
        // On the primary: "nothing to change" decided on a replica's older row would leave a level the owner just took back.
        const existing = await assertSkillReadable(ctx, skillId, userId, organizationId, "primary");

        if (!isSkillOwner(existing, { organizationId, userId })) {
            throw new LunoraError("FORBIDDEN", "Only the owner can change who may edit a skill");
        }

        if (skillVisibility(existing) !== "organization" || !existing.organizationId) {
            throw new LunoraError("BAD_REQUEST", "Only a skill shared with an organization has an access level");
        }

        if (existing.pluginInstallId || existing.source.type === "plugin") {
            throw new LunoraError("BAD_REQUEST", "A skill installed by a plugin has no access level");
        }

        const previous = existing.orgAccess ?? "none";

        if (previous === access) {
            return null;
        }

        // Still shared: an unshare that lands in between must not leave this level for the next share.
        const { applied } = await ctx.db.patchIf("skills", existing._id, {
            patch: { orgAccess: access, ...(access === "suggest" && { suggestingSince: ctx.now }) },
            where: { orgAccess: existing.orgAccess ?? null, visibility: "organization" },
        });

        if (!applied) {
            throw new LunoraError("CONFLICT", "The access level changed while you were saving it. Try again.");
        }

        // Leaving `suggest` ends what is pending. Arriving ends what an earlier period left (its job may have been lost, or passed over
        // one being applied), so nothing carries over. The cutoff there is before this write: one offered right after it stays.
        if (previous === "suggest" || access === "suggest") {
            await runAfterWithRetry(
                ctx.scheduler,
                0,
                internal.content_proposals.jobs.voidItemProposals,
                { before: access === "suggest" ? ctx.now - 1 : ctx.now, itemId: existing._id, kind: "skill" },
                CLEANUP_RETRY,
            );
        }

        await invalidateSkillsCache(ctx, userId);
        await recordSharingEventAfterWrite(ctx, {
            actorId: userId,
            itemId: existing._id,
            itemKind: "skill",
            kind: "skill.access_changed",
            levelFrom: previous,
            levelTo: access,
            organizationId: existing.organizationId,
            ownerId: existing.userId,
        });

        return null;
    });

/** Revisions one mutation deletes: a revision keeps the instructions and may be near 1 MiB, and a shard reads at most 32 MiB per transaction. */
export const HISTORY_PAGE = 10;

/** Deletes up to {@link HISTORY_PAGE} revisions of a skill and returns whether more remain. */
const deleteHistoryPage = async (context: MutationContext, skillId: Id<"skills">): Promise<boolean> => {
    const { isDone, page } = await context.db
        .query("skillHistory")
        .withIndex("by_skill_version", (query) => query.eq("skillId", skillId))
        .paginate({ cursor: null, numItems: HISTORY_PAGE });

    await Promise.all(page.map((row) => context.db.delete("skillHistory", row._id)));

    return !isDone;
};

/** Deletes what a long history left after the skill itself went, a page per run, scheduling itself while rows remain. */
export const purgeSkillHistory = internalMutation
    .input({ skillId: v.id("skills") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (await deleteHistoryPage(ctx, args.skillId)) {
            await runAfterWithRetry(ctx.scheduler, 0, internal.skills.functions.purgeSkillHistory, { skillId: args.skillId }, CLEANUP_RETRY);
        }

        return null;
    });

/** Revisions of the user's own edits that no skill reaches any more, a page a run, scheduling itself while rows remain. */
export const purgeUserSkillHistory = internalMutation
    .input({ userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (await deleteUserHistoryPage(ctx, args.userId)) {
            await runAfterWithRetry(ctx.scheduler, 0, internal.skills.functions.purgeUserSkillHistory, { userId: args.userId }, CLEANUP_RETRY);
        }

        return null;
    });

/**
 * Removes a skill and everything that hangs off it, for its owner: stats, the
 * owner's installation, every user's ratings, the imported files. Returns how many
 * files went. The caller decides who may delete (`deleteSkill`'s owner check; the
 * bundle rollback's own-rows check) and which rate limit applies.
 */
export const deleteSkillRows = async (
    context: MutationContext,
    skillId: Id<"skills">,
    userId: string,
    /** `deferHistory`: read no revision here and always leave them to {@link purgeSkillHistory}, for a call that deletes several skills. */
    options: {
        /** Runs after every other write, right before the skill row goes: a caller's own global write (its link) goes through here, so the row is the mutation's last. */
        beforeSkillDelete?: () => Promise<void>;
        deferHistory?: boolean;
    } = {},
): Promise<number> => {
    // Revisions are shard rows (no D1 statements) and keep the instructions and the author, so they go with the skill. A long history
    // goes a page at a time: the rest is left to a follow-up job, so one mutation never reads more than a page of them. This comes
    // first: a history read that fails must not leave a skill that stays without its attachments and ratings (global rows a rollback keeps).
    if (options.deferHistory === true || (await deleteHistoryPage(context, skillId))) {
        await runAfterWithRetry(context.scheduler, 0, internal.skills.functions.purgeSkillHistory, { skillId }, CLEANUP_RETRY);
    }

    // Nothing cascades. Stats and the caller's own installation are removed
    // here; other users' `userSkills` rows live in their shards and are
    // filtered out on read, because `context.db.get` returns null for them.
    const [stats, userSkill] = await Promise.all([
        context.db.skillStats.findFirst({ where: { skillId } }),
        context.db
            .query("userSkills")
            .withIndex("by_user_and_skill", (query) => query.eq("userId", userId).eq("skillId", skillId))
            .first(),
    ]);

    // Every user's ratings of this skill go with it — they are only reachable
    // through `skillId`, so they must be gone before the skill row is.
    await deleteSkillRatings(context.db, skillId);

    // Imported additional files (`skills/io.ts`): the rows now, their objects once this commits.
    const { page: files } = await context.db.skillFiles.findMany({ where: { skillId } });

    await Promise.all(files.map((file) => context.db.delete("skillFiles", file._id)));
    await scheduleObjectDeletion(
        context,
        files.map((file) => file.storageId),
    );

    if (stats) {
        await context.db.delete("skillStats", stats._id);
    }

    if (userSkill) {
        await context.db.delete("userSkills", userSkill._id);
    }

    // Invalidate cache
    await invalidateSkillsCache(context, userId);

    await options.beforeSkillDelete?.();

    // The global row goes last. A write after it that throws would roll back the revision deletes and the purge job (shard rows) but not
    // this delete, and the revisions left would be found through no skill.
    await context.db.delete("skills", skillId);

    return files.length;
};

/**
 * Delete a skill
 */
export const deleteSkill = authMutation
    .use(rateLimit("skills/delete"))
    .input({
        skillId: v.id("skills"),
    })
    .mutation(async ({ args: { skillId }, ctx }) => {
        const { userId } = ctx.user;
        const organizationId = ctx.user.activeOrganization?.id;

        const existing = await ctx.db.skills.findFirst({ where: { _id: skillId as Id<"skills"> } });

        if (!existing) {
            throw new LunoraError("NOT_FOUND", "Skill not found");
        }

        if (!isSkillOwner(existing, { organizationId, userId })) {
            throw new LunoraError("FORBIDDEN", "Not authorized to delete this skill");
        }

        const deletedFileCount = await deleteSkillRows(ctx, skillId, userId);

        // Suggestions may be pending from a time it was shared, so whatever it is now.
        await runAfterWithRetry(
            ctx.scheduler,
            0,
            internal.content_proposals.jobs.voidItemProposals,
            { before: ctx.now, itemId: skillId, kind: "skill" },
            CLEANUP_RETRY,
        );

        if (skillVisibility(existing) === "organization" && existing.organizationId) {
            await recordSharingEventAfterWrite(ctx, {
                actorId: userId,
                itemId: skillId,
                itemKind: "skill",
                kind: "skill.unshared",
                organizationId: existing.organizationId,
                ownerId: userId,
                viaAdmin: viaAdminOf(ctx.user),
            });
        }

        ctx.log.event("skills.delete", { deletedFileCount, skillId });
    });

/**
 * Set skill enabled/disabled for current user
 */
export const setSkillEnabled = authMutation
    .use(rateLimit("skills/update"))
    .input({
        enabled: v.boolean(),
        skillId: v.id("skills"),
    })
    .mutation(async ({ args: { enabled, skillId }, ctx }) => {
        const { userId } = ctx.user;
        const { now } = ctx;

        await assertSkillReadable(ctx, skillId, userId, ctx.user.activeOrganization?.id);

        // Get or create userSkills entry
        const userSkill = await ctx.db
            .query("userSkills")
            .withIndex("by_user_and_skill", (query) => query.eq("userId", userId).eq("skillId", skillId))
            .first();

        if (userSkill) {
            await ctx.db.patch("userSkills", userSkill._id, { enabled });
        } else {
            await ctx.db.insert("userSkills", {
                addedAt: now,
                autoRun: false,
                enabled,
                skillId,
                userId,
            });
        }

        // Invalidate cache because enabled status affects Level 1 metadata query
        await invalidateSkillsCache(ctx, userId);

        ctx.log.event("skills.set_enabled", { enabled, skillId });
    });

/**
 * Set skill auto-run preference (Phase 2 feature, schema ready)
 */
export const setSkillAutoRun = authMutation
    .use(rateLimit("skills/update"))
    .input({
        autoRun: v.boolean(),
        skillId: v.id("skills"),
    })
    .mutation(async ({ args: { autoRun, skillId }, ctx }) => {
        const { userId } = ctx.user;
        const { now } = ctx;

        await assertSkillReadable(ctx, skillId, userId, ctx.user.activeOrganization?.id);

        // Get or create userSkills entry
        const userSkill = await ctx.db
            .query("userSkills")
            .withIndex("by_user_and_skill", (query) => query.eq("userId", userId).eq("skillId", skillId))
            .first();

        if (userSkill) {
            await ctx.db.patch("userSkills", userSkill._id, { autoRun });
        } else {
            await ctx.db.insert("userSkills", {
                addedAt: now,
                autoRun,
                enabled: true, // Enable by default when setting auto-run
                skillId,
                userId,
            });

            // A new enabled link changes the skills the user sees and the guidance a coding agent is sent; a changed flag on an existing link does not.
            await invalidateSkillsCache(ctx, userId);
        }

        ctx.log.event("skills.set_auto_run", { autoRun, skillId });
    });

export const getSkillCountInternal = internalQuery
    .input({
        userId: v.string(),
    })
    .query(async ({ args: { userId }, ctx: context }) => await context.db.skills.count({ userId }));

export const calculateSkillCount = internalAction
    .input({
        isPremium: v.boolean(),
        userId: v.string(),
    })
    .output(
        v.object({
            canCreate: v.boolean(),
            count: v.number(),
            isPremium: v.boolean(),
            limit: v.union(v.number(), v.null()),
        }),
    )
    .action(async ({ args: { isPremium, userId }, ctx: context }) => {
        // Use aggregate for efficient counting (O(log n) instead of O(n))
        const count = await context.runQuery(internal.skills.functions.getSkillCountInternal, {
            userId,
        });

        const limit = isPremium ? null : FREE_SKILL_LIMIT;
        const canCreate = isPremium || count < FREE_SKILL_LIMIT;

        return {
            canCreate,
            count,
            isPremium,
            limit,
        };
    });

/**
 * Get skill count and limit information for the current user
 * Uses ActionCache for efficient caching (30 second TTL)
 */
export const getSkillCount = authAction
    .use(rateLimit("library/read"))
    .output(v.object({ canCreate: v.boolean(), count: v.number(), isPremium: v.boolean(), limit: v.union(v.number(), v.null()) }))
    .action(async ({ ctx }) => {
        const { userId } = ctx.user;

        // Handle anonymous users - return limit info but can't create
        if (!userId) {
            return {
                canCreate: false,
                count: 0,
                isPremium: false,
                limit: FREE_SKILL_LIMIT,
            };
        }

        const isPremium = ctx.user.plan === "premium" || ctx.user.isAdmin;

        // Use ActionCache for efficient caching (30 second TTL - count changes frequently)
        const cache = new ActionCache<{ isPremium: boolean; userId: string }, { canCreate: boolean; count: number; isPremium: boolean; limit: null | number }>(
            undefined,
            {
                action: internal.skills.functions.calculateSkillCount,
                name: "skillCount",
                ttl: 30 * 1000, // 30 seconds
            },
        );

        const counts = await cache.fetch(ctx, { isPremium, userId });

        ctx.log.event("skills.count", { canCreate: counts.canCreate, count: counts.count, isPremium });

        return counts;
    });

export const recordSkillInvocation = authMutation
    .use(rateLimit("skills/invoke"))
    .input({
        durationMs: v.optional(v.number()),
        errorMessage: v.optional(v.string().max(MAX_LENGTH.text)),
        parameters: v.optional(vJsonValue),
        skillId: v.id("skills"),
        status: v.union(v.literal("completed"), v.literal("failed")),
        threadId: v.optional(v.id("threads")),
        trigger: v.union(v.literal("slash_command"), v.literal("auto_trigger")),
    })
    .mutation(async ({ args: { durationMs, errorMessage, parameters, skillId, status, threadId, trigger }, ctx }) => {
        assertJsonWithinLimit(parameters, "parameters");
        const { userId } = ctx.user;
        const { now } = ctx;

        // Without this, any caller could inflate any skill's usage count.
        await assertSkillReadable(ctx, skillId, userId, ctx.user.activeOrganization?.id);

        // Record invocation
        await ctx.db.insert("skillInvocations", {
            createdAt: now,
            durationMs,
            errorMessage,
            parameters,
            skillId,
            status,
            threadId,
            trigger,
            userId,
        });

        // Update skillStats
        const stats = await ctx.db.skillStats.findFirst({ where: { skillId } });

        if (stats) {
            await ctx.db.patch("skillStats", stats._id, {
                lastUsedAt: now,
                usageCount: (stats.usageCount || 0) + 1,
            });
        }

        ctx.log.event("skills.record_invocation", { hasStats: Boolean(stats), skillId, status });
    });
