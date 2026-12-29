/**
 * Repair with resume. Two steps:
 *   1. `beginRepair` (mutation) links every child that exists (`repairRows`), takes the lease for what is left (a new
 *      generation, so a stale action stops), and returns the children that still need creating with their intent rows.
 *   2. `repairPlugin` (action) takes the file again, checks it is the one the install was made from, creates only the
 *      missing children through the same child operations as install, and finishes the install or keeps it for repair.
 *
 * The file is needed because a child that never existed can only be made from its entry in the file.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { patchThread } from "../agent/table-writes";
import { internalMutation, internalQuery } from "../_generated/server";
import { authAction } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { assertSelectionImportable, runBundleImport } from "../skills/bundle-plan";
import { planFor } from "../skills/bundle";
import { assertMayMakeWebhooks, assertNoToolConfig, checkPluginFile } from "./install-action";
import { childOps, importFailure } from "./install-ops";
import { incomingEntryHash } from "./entry-hash";
import { refuseUnderKillSwitch } from "./gate";
import { heldInstall, heldInstallForShardWrite, patchInstallIf, STALE } from "./held-install";
import { pluginSkillsByKey } from "./live-hash";
import { refuseWhileErasing, refuseWhileMerging, releaseWhileMerging, requireOwnerShard } from "./owner-shard";
import { childIdByMarker, detachDropped, refuseUnrepairable, repairRows } from "./repair";
import { LEASE_MS, markerFor } from "./logic";
import { vPluginItemKind } from "./validators";
import { countKinds } from "./update-preview";

type EntryKind = "group" | "skill" | "trigger";

const vEntry = v.object({ contentHash: v.string().max(128), entryKey: v.string().max(256), kind: vPluginItemKind });

export const beginRepair = internalMutation
    .input({
        contentHash: v.string().max(128),
        entries: v.optional(v.array(vEntry)),
        fileKeys: v.optional(v.array(v.string().max(256))),
        pluginSlug: v.string().max(64),
        userId: v.string().max(128),
        /** The file header's version: the body hash leaves the header out, so the version is checked on its own. */
        version: v.optional(v.string().max(64)),
    })
    .output(
        v.object({
            /** Webhooks repair found made by an earlier call: their one-time secret may not have been shown. */
            adoptedWebhooks: v.array(v.object({ entryKey: v.string(), id: v.string() })),
            existing: v.array(v.object({ entryKey: v.string(), itemId: v.string() })),
            generation: v.number(),
            installId: v.string(),
            kept: v.array(v.string()),
            linked: v.number(),
            missing: v.array(v.object({ entryKey: v.string(), intentId: v.string(), kind: vPluginItemKind })),
            moreDropped: v.boolean(),
            outdated: v.boolean(),
            /** Nothing is missing, but a group may still name a deleted skill: the lease is held for the remap. */
            remapOwed: v.boolean(),
            status: v.union(v.literal("installed"), v.literal("needs-repair")),
            unresolved: v.array(v.string()),
        }),
    )
    .mutation(
        async ({ args, ctx }) =>
            await beginRepairRows(
                ctx,
                args.userId,
                args.pluginSlug,
                args.contentHash,
                args.entries,
                args.fileKeys === undefined ? undefined : new Set(args.fileKeys),
                args.version,
            ),
    );

export const beginRepairRows = async (
    ctx: MutationCtx,
    userId: string,
    pluginSlug: string,
    contentHash: string,
    /** Every entry the file would create. One with no row yet (an install stopped before it was reached) gets an intent row. */
    entries: { contentHash: string; entryKey: string; kind: EntryKind }[] = [],
    /** Every key the file holds. With it, an install kept from an update detaches the children the file dropped. */
    fileKeys?: ReadonlySet<string>,
    /** The file header's version, which must be the one the install finishes at: recreated children are stamped with it. */
    version?: string,
): Promise<{
    adoptedWebhooks: { entryKey: string; id: string }[];
    existing: { entryKey: string; itemId: string }[];
    generation: number;
    installId: string;
    /** Children the update dropped, detached and kept as the person's own. */
    kept: string[];
    linked: number;
    missing: { entryKey: string; intentId: string; kind: EntryKind }[];
    /** More dropped children remain: call again before creating anything or finishing. */
    moreDropped: boolean;
    /** A linked child holds other content than the file's entry: the finished install is partial until an update rewrites it. */
    outdated: boolean;
    /** Nothing is missing, but a group may still name a deleted skill: the install is held (leased) for the remap. */
    remapOwed: boolean;
    status: "installed" | "needs-repair";
    /** Children whose pending hash is not settled yet: the install may not finish while any remains. */
    unresolved: string[];
}> => {
    requireOwnerShard(userId, "repair");
    await refuseWhileErasing(ctx, userId);
    await refuseWhileMerging(ctx, userId);

    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug, userId } });

    if (!install) {
        throw new LunoraError("NOT_FOUND", `The plugin "${pluginSlug}" is not installed`);
    }

    // Repair may only use the file this install was made from (or last updated to). Any other file would create children from different content.
    // A stopped update is the exception: its repair creates nothing from the file, and the stored hash is still the old file's.
    if (
        install.status !== "updating" &&
        (install.contentHash !== contentHash || (version !== undefined && version !== (install.targetVersion ?? install.version)))
    ) {
        throw new LunoraError("CONFLICT", "This is not the file the plugin was installed from. Preview it again to repair it.");
    }

    // The lease is written from the clock (`Date.now()`), so it is read against the clock too, not the action's start time.
    // repo-rule-disable-next-line date-now-in-transaction -- a lease is written and read on the wall clock: a mutation composed from an action inherits the action's start time
    refuseUnrepairable(install, pluginSlug, Date.now());

    const installId = install._id as string;

    // The claim comes first: the generation and a live lease, then the marker again. Every write below (intents, links, a settled
    // pending hash) is made under it, so a merge that starts later sees the lease, and one that started earlier refuses here before
    // anything was written. A stopped update keeps its status: its repair settles it.
    const claimed = install.generation + 1;
    const priorStatus = install.status;
    const release = async (status: string): Promise<void> => {
        await ctx.db.patchIf("pluginInstalls", install._id as Id<"pluginInstalls">, {
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            patch: { leaseUntil: Date.now(), status, updatedAt: ctx.now },
            where: { generation: claimed },
        });
    };

    await patchInstallIf(
        ctx,
        install._id as Id<"pluginInstalls">,
        install.generation,
        // repo-rule-disable-next-line date-now-in-transaction -- a lease is written and read on the wall clock: a mutation composed from an action inherits the action's start time
        { generation: claimed, leaseUntil: Date.now() + LEASE_MS, ...(priorStatus !== "updating" && { status: "installing" }), updatedAt: ctx.now },
        STALE,
        priorStatus,
    );

    try {
        await releaseWhileMerging(ctx, userId, async () => await release(priorStatus));

        return await repairClaimed(ctx, { claimed, entries, fileKeys, install, installId, pluginSlug, release, userId });
    } catch (error) {
        // A step that failed after the claim must not hold the install for the whole lease; a miss (another claim) writes nothing.
        await release(priorStatus === "installing" ? "needs-repair" : priorStatus);

        throw error;
    }
};

const repairClaimed = async (
    ctx: MutationCtx,
    {
        claimed,
        entries,
        fileKeys,
        install,
        installId,
        pluginSlug,
        release,
        userId,
    }: {
        claimed: number;
        entries: { contentHash: string; entryKey: string; kind: EntryKind }[];
        fileKeys?: ReadonlySet<string>;
        install: Doc<"pluginInstalls">;
        installId: string;
        pluginSlug: string;
        release: (status: string) => Promise<void>;
        userId: string;
    },
): Promise<Awaited<ReturnType<typeof beginRepairRows>>> => {
    // An install stopped by a rate limit has rows only for the entries it reached; the rest get theirs now, so none is skipped.
    // Not for a stopped update: its file was not checked above, so it may not add children.
    if (install.status !== "updating") {
        const { page: existingRows } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
        const known = new Set(existingRows.map((row) => row.entryKey));

        for (const entry of entries) {
            if (known.has(entry.entryKey)) {
                continue;
            }

            await ctx.db.insert("pluginItems", {
                contentHash: entry.contentHash,
                createdAt: ctx.now,
                entryKey: entry.entryKey,
                installId,
                kind: entry.kind,
                state: "intent",
                userId,
            });
        }
    }

    const result = await repairRows(
        ctx,
        userId,
        pluginSlug,
        fileKeys,
        fileKeys === undefined ? undefined : new Map(entries.map((entry) => [entry.entryKey, entry.contentHash] as const)),
        claimed,
    );
    const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
    const existing = page.flatMap((row) =>
        row.state === "created" && row.kind === "skill" && row.itemId ? [{ entryKey: row.entryKey, itemId: row.itemId }] : [],
    );
    const missing = page
        .filter((row) => row.state === "intent" && result.missing.includes(row.entryKey))
        .map((row) => {
            return { entryKey: row.entryKey, intentId: row._id as string, kind: row.kind };
        });

    const unresolved = result.missing.filter((key) => missing.every((row) => row.entryKey !== key));

    // A call that settles a stopped update creates nothing: its file was not checked against the install, so it may hold other
    // content than the stored hash. A child it turned back into an intent is made by the next call, with the install's own file.
    const settledUpdate = install.status === "updating";
    // With nothing missing but a remap owed, the call goes on to the takeover: the action's remap runs under its lease.
    const takeover = !(result.status === "installed" || (missing.length === 0 && !result.remapOwed) || result.moreDropped || settledUpdate);
    // `repairRows` ends the repair itself (next generation, lease released) when it finished or settled the install; otherwise the claim is still held.
    const current = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: install._id } });

    if (!current) {
        throw new LunoraError("NOT_FOUND", `The plugin "${pluginSlug}" is not installed`);
    }

    if (!takeover) {
        // `repairRows` ended the repair itself (generation moved on from the claim, lease released) when it finished or settled the
        // install. The generation returned is the one that step wrote, never a fresh read: another operation may have claimed since.
        const ended = result.status === "installed" || (settledUpdate && !result.moreDropped);

        if (!ended) {
            await release(install.status === "installing" ? "needs-repair" : install.status);
        }

        return {
            adoptedWebhooks: result.adoptedWebhooks ?? [],
            existing,
            generation: ended ? claimed + 1 : claimed,
            installId,
            kept: result.kept,
            linked: result.linked,
            missing: [],
            moreDropped: result.moreDropped,
            outdated: result.outdated,
            remapOwed: false,
            status: result.status,
            unresolved: settledUpdate ? result.missing : unresolved,
        };
    }

    // Takeover: the claim made above carries over, so an action started before this one writes nothing more and no other repair or
    // uninstall starts while this one creates children. The action ends it with `finishInstall` or `markNeedsRepair`.
    return {
        adoptedWebhooks: result.adoptedWebhooks ?? [],
        existing,
        generation: claimed,
        installId,
        kept: result.kept,
        linked: result.linked,
        missing,
        moreDropped: false,
        outdated: result.outdated,
        remapOwed: result.remapOwed === true,
        status: "needs-repair",
        unresolved,
    };
};

/**
 * Ends a repair that created children: like `finishInstall`, but the install is `partial` when a linked child still holds other
 * content than the file's entry for it (`beginRepair` says so). Repair does not rewrite a child; an update of the same file does.
 */
export const finishRepair = internalMutation
    .input({ generation: v.number(), installId: v.string().max(128), partial: v.boolean() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const install = await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);
        const version = install.targetVersion ?? install.version;

        await patchInstallIf(ctx, args.installId as Id<"pluginInstalls">, args.generation, {
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            leaseUntil: Date.now(),
            partial: args.partial,
            status: "installed",
            ...(install.targetVersion !== undefined && { targetVersion: version }),
            updatedAt: ctx.now,
            version,
        });

        return null;
    });

/**
 * The slugs the installed skills hold now, by entry key. The file is planned with them, so a skill that already holds its slug
 * hashes as the file's entry does, instead of reading as a changed one because the slug looks taken.
 */
export const loadOwnSlugs = internalQuery
    .input({ pluginSlug: v.string().max(64), userId: v.string().max(128) })
    .output(v.array(v.object({ entryKey: v.string(), slug: v.string() })))
    .query(async ({ args, ctx }) => {
        requireOwnerShard(args.userId, "repair");

        const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug: args.pluginSlug, userId: args.userId } });

        if (!install) {
            return [];
        }

        const installId = install._id as string;
        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
        const slugs: { entryKey: string; slug: string }[] = [];
        const skills = await pluginSkillsByKey(ctx, installId);

        for (const link of page) {
            if (link.kind !== "skill" || link.state !== "created") {
                continue;
            }

            const skill = skills.get(link.entryKey);

            if (skill && skill.userId === args.userId) {
                slugs.push({ entryKey: link.entryKey, slug: skill.slug });
            }
        }

        return slugs;
    });

/** Distinct skills from outside the plugin that one check looks up: a plugin has at most 9 group chats, so this is generous. */
const OUTSIDE_SKILL_LOOKUPS = 200;

/** The group chats among `entryKeys` of the install that still name a skill that is gone: a repair finishes partial while any remains. */
export const groupsNamingGoneSkills = internalMutation
    .input({ entryKeys: v.array(v.string().max(256)).max(100), installId: v.string().max(128), userId: v.string().max(128) })
    .output(v.array(v.string()))
    .mutation(async ({ args, ctx }) => {
        requireOwnerShard(args.userId, "repair");

        const installSkills = await pluginSkillsByKey(ctx, args.installId);
        const known = new Set([...installSkills.values()].map((skill) => skill._id as string));
        const dead: string[] = [];
        // One primary lookup per distinct skill id, however many groups name it.
        const outside = new Map<string, boolean>();

        // A skill the owner added from outside the plugin is read; one that is gone from the primary is dead. Past the bound the rest
        // are not looked up and read as present: the same groups come in the same order on every call, so reading them as gone would
        // keep the install partial for good.
        const isGone = async (skillId: string): Promise<boolean> => {
            if (known.has(skillId)) {
                return false;
            }

            const cached = outside.get(skillId);

            if (cached !== undefined) {
                return cached;
            }

            const gone =
                outside.size < OUTSIDE_SKILL_LOOKUPS && !(await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skillId as Id<"skills"> } }));

            outside.set(skillId, gone);

            return gone;
        };

        for (const key of args.entryKeys) {
            const marker = markerFor(args.installId, key);
            const thread = await ctx.db
                .query("threads")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
                .first();
            const group = thread && thread.userId === args.userId ? thread.groupChat : undefined;

            if (!group) {
                continue;
            }

            const named = [
                ...group.participants.map((participant) => participant.skillId),
                ...(group.synthesizerSkillId === undefined ? [] : [group.synthesizerSkillId]),
            ];

            for (const skillId of named) {
                if (await isGone(skillId)) {
                    dead.push(key);
                    break;
                }
            }
        }

        return dead;
    });

/**
 * Points each group chat of the install at the skill repair made in place of a deleted one, exactly: `replacedItemId` on a skill link
 * is the id the group named, the link's `itemId` the new one. Order and every other participant stay. The old id is cleared by
 * `clearRemappedIds`, once these patches are committed, so an interrupted call is finished by the next. Returns the install's linked group chats (entry keys).
 * Bounded by the bundle limits: at most 9 skill links and 9 group chats.
 */
export const remapGroupParticipants = internalMutation
    .input({ generation: v.number(), installId: v.string().max(128), userId: v.string().max(128) })
    .output(v.array(v.string()))
    .mutation(async ({ args, ctx }) => {
        requireOwnerShard(args.userId, "repair");

        const install = await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        if (install.userId !== args.userId) {
            throw new LunoraError("NOT_FOUND", "That plugin is not installed");
        }

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        const replacement = new Map<string, string>();

        for (const link of page) {
            if (link.kind === "skill" && link.state === "created" && link.itemId && link.replacedItemId && link.replacedItemId !== link.itemId) {
                replacement.set(link.replacedItemId, link.itemId);
            }
        }

        const groups: string[] = [];

        for (const link of page) {
            if (link.kind !== "group" || link.state !== "created") {
                continue;
            }

            const thread = await ctx.db
                .query("threads")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(args.installId, link.entryKey)))
                .first();
            const stored = thread && thread.userId === args.userId ? thread.groupChat : undefined;

            if (!thread || !stored) {
                continue;
            }

            groups.push(link.entryKey);

            const swap = (skillId: string) => replacement.get(skillId) ?? skillId;
            const participants: typeof stored.participants = [];

            for (const participant of stored.participants) {
                const skillId = swap(participant.skillId);

                // The owner may have added the replacement already: keep one.
                if (participants.every((kept) => kept.skillId !== skillId)) {
                    participants.push(skillId === participant.skillId ? participant : { addedAt: participant.addedAt, skillId });
                }
            }

            const synthesizerSkillId = stored.synthesizerSkillId === undefined ? undefined : swap(stored.synthesizerSkillId);
            const changed =
                participants.length !== stored.participants.length ||
                participants.some((participant, index) => participant.skillId !== stored.participants[index]!.skillId) ||
                synthesizerSkillId !== stored.synthesizerSkillId;

            if (changed) {
                await patchThread(ctx.db, thread._id, {
                    groupChat: { ...stored, participants, ...(synthesizerSkillId !== undefined && { synthesizerSkillId }) },
                });
            }
        }

        return groups;
    });

/**
 * Clears a skill link's old id once no group of the install names it. A call of its own, after the group patches committed: those
 * are shard-local and roll back with a failed call, while this write to a `.global()` row would not, and the next repair still needs
 * the old id to find the groups. It reads the groups itself, so an interrupted remap clears nothing.
 */
export const clearRemappedIds = internalMutation
    .input({ generation: v.number(), installId: v.string().max(128), userId: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        requireOwnerShard(args.userId, "repair");

        const install = await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        if (install.userId !== args.userId) {
            throw new LunoraError("NOT_FOUND", "That plugin is not installed");
        }

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        const owed = page.filter((link) => link.state === "created" && link.replacedItemId);

        if (owed.length === 0) {
            return null;
        }

        const named = new Set<string>();

        for (const link of page) {
            if (link.kind !== "group" || link.state !== "created") {
                continue;
            }

            const thread = await ctx.db
                .query("threads")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(args.installId, link.entryKey)))
                .first();
            const stored = thread && thread.userId === args.userId ? thread.groupChat : undefined;

            for (const skillId of [
                ...(stored?.participants.map((participant) => participant.skillId) ?? []),
                ...(stored?.synthesizerSkillId ? [stored.synthesizerSkillId] : []),
            ]) {
                named.add(skillId);
            }
        }

        for (const link of owed) {
            if (!named.has(link.replacedItemId as string)) {
                await ctx.db.patch("pluginItems", link._id, { replacedItemId: "" });
            }
        }

        return null;
    });

/**
 * Deletes the skills the update set aside and the file dropped, once the repair's creates are done (`beginRepair` leaves them while a
 * child is still to be made: a create stopped by a rate limit must not cost the old skill). A few a call; `more` says to call again.
 */
export const settleDroppedSetAside = internalMutation
    .input({ fileKeys: v.array(v.string().max(256)), generation: v.number(), installId: v.string().max(128), userId: v.string().max(128) })
    .output(v.object({ kept: v.array(v.string()), more: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        requireOwnerShard(args.userId, "repair");

        const install = await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        if (install.userId !== args.userId) {
            throw new LunoraError("NOT_FOUND", "That plugin is not installed");
        }

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });

        return await detachDropped(ctx, args.installId, args.userId, page as never, new Set(args.fileKeys), "only");
    });

/** The id of the child that carries a marker, if it exists and belongs to the owner: what a create that threw may have left behind. */
export const childIdForMarker = internalMutation
    .input({ kind: vPluginItemKind, marker: v.string().max(256), userId: v.string().max(128) })
    .output(v.union(v.null(), v.string()))
    .mutation(async ({ args, ctx }) => (await childIdByMarker(ctx, args.kind, args.marker, args.userId)) ?? null);

/** A child repair is about to create is baselined on the plan that creates it, which may differ from the install's (a slug taken since). */
export const setIntentHash = internalMutation
    .input({ contentHash: v.string().max(128), generation: v.number(), installId: v.string().max(128), intentId: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);
        await ctx.db.patch("pluginItems", args.intentId as Id<"pluginItems">, { contentHash: args.contentHash });

        return null;
    });

export const repairPlugin = authAction
    .input({
        contentHash: v.string().max(128),
        markdown: v.sensitive(v.string().max(MAX_LENGTH.document)),
        pluginSlug: v.string().max(64),
    })
    .output(
        v.object({
            /** Webhooks an earlier, interrupted call made: their one-time secret may never have been shown, so the owner should rotate it. */
            adoptedWebhooks: v.array(v.object({ entryKey: v.string(), id: v.string() })),
            created: v.array(v.string()),
            /** The children made now, as install returns them: a new webhook's id and its one-time secret. */
            items: v.array(v.object({ id: v.string(), key: v.string(), kind: vPluginItemKind, title: v.string(), webhookSecret: v.optional(v.string()) })),
            // Children an interrupted update meant to drop: now the person's own, no longer part of the plugin.
            kept: v.array(v.string()),
            status: v.union(v.literal("installed"), v.literal("needs-repair")),
            /** Group chats that still name a skill that is gone after repair: the install is partial until the group chat is fixed. */
            unmatchedGroups: v.array(v.string()),
        }),
    )
    .action(async ({ args, ctx }) => {
        let adoptedWebhooks: { entryKey: string; id: string }[] = [];

        const attempt = async (): Promise<{
            created: string[];
            items: Awaited<ReturnType<typeof runBundleImport>>;
            kept: string[];
            status: "installed" | "needs-repair";
            unmatchedGroups: string[];
        }> => {
            if (ctx.user.activeOrganization) {
                throw new LunoraError("UNPROCESSABLE", "Organization plugin installs are not available yet");
            }

            refuseUnderKillSwitch();

            const { confirmHash, hash, header } = await checkPluginFile(args.markdown);

            if (header.slug !== args.pluginSlug || (confirmHash !== args.contentHash && hash !== args.contentHash)) {
                throw new LunoraError("BAD_REQUEST", "This is not the file the plugin was installed from. Preview it again to repair it.");
            }

            const { userId } = ctx.user;
            const ownSlugs = await ctx.runQuery(internal.plugins.repair_resume.loadOwnSlugs, { pluginSlug: args.pluginSlug, userId });
            const { entries } = await planFor(ctx, args.markdown, undefined, { ownSlugs });

            assertNoToolConfig(entries);

            // Every entry of the file, plannable or not: one that cannot be planned now (its model is gone) still gets an intent row, so
            // repair cannot finish without it. Its hash is the one an update compares (`incomingEntryHash`), so an unchanged trigger that
            // an update carried forward past a retired model reads as matching.
            const planned = await Promise.all(
                entries.map(async (entry) => {
                    return { contentHash: await incomingEntryHash(entry), entryKey: entry.key, kind: entry.kind };
                }),
            );
            const begin = async () =>
                await ctx.runMutation(internal.plugins.repair_resume.beginRepair, {
                    contentHash: hash,
                    entries: planned,
                    fileKeys: entries.map((entry) => entry.key),
                    pluginSlug: args.pluginSlug,
                    userId,
                    version: header.version,
                });
            let begun = await begin();
            const kept = [...begun.kept];

            // Dropped children are detached a few per call (a mutation has a statement budget); nothing is created or finished until none remain.
            while (begun.moreDropped) {
                begun = await begin();
                kept.push(...begun.kept);
            }

            // Every call remaps the groups, the one that created nothing too: an earlier call may have stopped after its last skill was
            // made and before the groups were pointed at it.
            const remapGroups = async (generation: number, installId: string): Promise<string[]> => {
                const groups = await ctx.runMutation(internal.plugins.repair_resume.remapGroupParticipants, { generation, installId, userId });

                // After the group patches committed, never in the same call.
                await ctx.runMutation(internal.plugins.repair_resume.clearRemappedIds, { generation, installId, userId });

                return groups.length === 0
                    ? []
                    : await ctx.runMutation(internal.plugins.repair_resume.groupsNamingGoneSkills, { entryKeys: groups, installId, userId });
            };

            adoptedWebhooks = begun.adoptedWebhooks;

            if (begun.missing.length === 0) {
                // A remap is owed: the lease is held. The install stays `needs-repair` if the remap throws, so the next call does it again.
                if (begun.remapOwed) {
                    try {
                        const unmatchedGroups = await remapGroups(begun.generation, begun.installId);

                        if (begun.unresolved.length > 0) {
                            await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation: begun.generation, installId: begun.installId });

                            return { created: [], items: [], kept, status: "needs-repair", unmatchedGroups };
                        }

                        await ctx.runMutation(internal.plugins.repair_resume.finishRepair, {
                            generation: begun.generation,
                            installId: begun.installId,
                            partial: begun.outdated || unmatchedGroups.length > 0,
                        });

                        return { created: [], items: [], kept, status: "installed", unmatchedGroups };
                    } catch (error) {
                        await ctx
                            .runMutation(internal.plugins.install_steps.markNeedsRepair, { generation: begun.generation, installId: begun.installId })
                            .catch(() => undefined);

                        throw error;
                    }
                }

                const unmatchedGroups = await remapGroups(begun.generation, begun.installId);

                // An install already finished by `beginRepair` becomes partial while a group still names a gone skill.
                if (begun.status === "installed" && unmatchedGroups.length > 0) {
                    await ctx.runMutation(internal.plugins.repair_resume.finishRepair, {
                        generation: begun.generation,
                        installId: begun.installId,
                        partial: true,
                    });
                }

                return { created: [], items: [], kept, status: begun.status, unmatchedGroups };
            }

            const missingKeys = new Set(begun.missing.map((entry) => entry.entryKey));
            const intentByKey = new Map(begun.missing.map((entry) => [entry.entryKey, entry.intentId] as const));
            const hashByKey = new Map(planned.map((entry) => [entry.entryKey, entry.contentHash] as const));

            try {
                assertSelectionImportable(entries, missingKeys);
                await assertMayMakeWebhooks(ctx, entries, missingKeys);
            } catch (error) {
                // An entry that cannot be planned or made now stays an intent: the install is left for repair, not held under this lease.
                await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation: begun.generation, installId: begun.installId });

                throw error;
            }

            const plan = ctx.user.plan ?? undefined;
            const isPremium = plan === "premium" || ctx.user.isAdmin === true;
            const ops = childOps(ctx, {
                generation: begun.generation,
                installId: begun.installId,
                intentFor: async (key) => {
                    const intentId = intentByKey.get(key);

                    if (intentId === undefined) {
                        throw new LunoraError("CONFLICT", `No intent row for "${key}"`);
                    }

                    await ctx.runMutation(internal.plugins.repair_resume.setIntentHash, {
                        contentHash: hashByKey.get(key) ?? "",
                        generation: begun.generation,
                        installId: begun.installId,
                        intentId,
                    });

                    return intentId;
                },
                isPremium,
                plan,
                userId,
                version: header.version,
            });

            try {
                const knownIds = new Map(begun.existing.map((row) => [row.entryKey, row.itemId] as const));
                const created = await runBundleImport(entries, missingKeys, ops, { keepOnRateLimit: true, knownIds });

                // The creates are done: the skills the update set aside and the file dropped can go now.
                for (let more = true; more;) {
                    const settled = await ctx.runMutation(internal.plugins.repair_resume.settleDroppedSetAside, {
                        fileKeys: entries.map((entry) => entry.key),
                        generation: begun.generation,
                        installId: begun.installId,
                        userId,
                    });

                    kept.push(...settled.kept);
                    more = settled.more;
                }

                const unmatchedGroups = await remapGroups(begun.generation, begun.installId);

                // A child whose pending hash is still unresolved keeps the install in needs-repair, with its target version unchanged.
                if (begun.unresolved.length > 0) {
                    await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation: begun.generation, installId: begun.installId });

                    return { created: created.map((item) => item.key), items: created, kept, status: "needs-repair", unmatchedGroups };
                }

                await ctx.runMutation(internal.plugins.repair_resume.finishRepair, {
                    generation: begun.generation,
                    installId: begun.installId,
                    partial: begun.outdated || unmatchedGroups.length > 0,
                });

                return { created: created.map((item) => item.key), items: created, kept, status: "installed", unmatchedGroups };
            } catch (error) {
                // Guarded: a lease that expired meanwhile makes this throw too, and the import's own error (and its retry hint) is the one to show.
                await ctx
                    .runMutation(internal.plugins.install_steps.markNeedsRepair, { generation: begun.generation, installId: begun.installId })
                    .catch(() => undefined);

                throw importFailure(error);
            }
        };

        try {
            const result = await attempt();

            // Counts only.
            ctx.log.event("plugins.repair", {
                ...countKinds(result.created),
                created: result.created.length,
                kept: result.kept.length,
                status: result.status,
                unmatchedGroups: result.unmatchedGroups.length,
            });

            return { ...result, adoptedWebhooks };
        } catch (error) {
            ctx.log.event("plugins.repair_failed", {});

            throw error;
        }
    });
