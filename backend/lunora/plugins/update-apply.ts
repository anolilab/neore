/**
 * Applying an update, in internal mutations the update action calls in order:
 *   1. `beginUpdate` takes the install's lease (status `updating`, a new generation);
 *   2. `updateSkillChild`, `updateTriggerChild` and `updateGroupChild` rewrite one unedited child in place, after setting the
 *      child's pending hash;
 *   3. `retireGroupChild` and `dropGroupLink` remove a group chat the new version drops, `removeChild`, `detachChild` and
 *      `dropChildLink` the other dropped children;
 *   4. `finishUpdate` returns the install to `installed` at the new version.
 *
 * Every step checks the generation, so a stale action writes nothing. A child whose live content is not the
 * installed content is refused inside the same mutation that would write it. The pending hash is cleared to "",
 * which means "none": the schema has no way to clear an optional field.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { requireLiveSignIn } from "../auth/lib/live-sign-in";
import { normalizeGroupOptions, validateParticipantIds } from "../chat/group/logic";
import { vGroupChatMode } from "../chat/group/validators";
import { endUnsent, SWITCHED_OFF_DELIVERY } from "../triggers/computer";
import { watchesSomethingElse } from "../triggers/event-sources";
import {
    assertBotRoutineOptions,
    assertCronExpression,
    assertCustomModelRunnable,
    assertWebhookTemplateFits,
    checkedEventSource,
    cleanPromptField,
    deleteTriggerRows,
    insertTrigger,
    triggerCreateFields,
    triggerTypeSchema,
    webhookSetup,
} from "../triggers/functions";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { patchRow } from "../lib/patch";
import { assertTimeZone } from "../lib/schedule-zone";
import { MAX_LENGTH } from "../lib/validators";
import { groupRowHash, normalizeGroupTitle, skillRowHash, triggerRowHash } from "./entry-hash";
import { skillVisibility } from "../skills/access";
import { invalidateSkillsCache } from "../skills/cache";
import { deleteSkillRows } from "../skills/functions";
import { groupFingerprint } from "../chat/group/fingerprint";
import { threadSharedPrivately } from "../chat/group/shared";
import { ensureSlugUnique, validateSlug } from "../skills/validators";
import { heldInstall, heldInstallForShardWrite, patchInstallIf, STALE } from "./held-install";
import { liveHashOf } from "./live-hash";
import { recordMissingRevision } from "./pending-history";
import { LEASE_MS, markerFor, parseMarker } from "./logic";
import { refuseWhileErasing, refuseWhileMerging, releaseWhileMerging } from "./owner-shard";
import { currentSkill, detachSkill, hasRatings, patchSkillIfCurrent, setAsideSlug } from "./set-aside";
import { groupUsing, restoreSetAsideBatch } from "./set-aside-settle";

export const beginUpdate = internalMutation
    .input({ expectedGeneration: v.number(), installId: v.string().max(128), targetVersion: v.string().max(32), userId: v.string().max(128) })
    .output(v.number())
    .mutation(async ({ args, ctx }) => {
        await refuseWhileErasing(ctx, args.userId);
        await refuseWhileMerging(ctx, args.userId);

        const install = await ctx.db.pluginInstalls.findFirst({
            consistency: "primary",
            where: { _id: args.installId as Id<"pluginInstalls">, userId: args.userId },
        });

        if (!install) {
            throw new LunoraError("NOT_FOUND", "The plugin is not installed");
        }

        if (install.status !== "installed") {
            throw new LunoraError("CONFLICT", `The plugin is ${install.status}, not installed`);
        }

        // The plan was made from the install as it was read: if another update finished since, the plan is stale and the caller must preview again.
        if (install.generation !== args.expectedGeneration) {
            throw new LunoraError("CONFLICT", "The plugin changed while this update was being prepared. Preview it again.");
        }

        const generation = install.generation + 1;

        // Conditional on the generation that was read: of two callers with the same plan, one takes the lease and the other is told to preview again.
        await patchInstallIf(
            ctx,
            args.installId as Id<"pluginInstalls">,
            install.generation,
            {
                generation,
                // repo-rule-disable-next-line date-now-in-transaction -- a lease is written and read on the wall clock: a mutation composed from an action inherits the action's start time
                leaseUntil: Date.now() + LEASE_MS,
                status: "updating",
                targetVersion: args.targetVersion,
                updatedAt: ctx.now,
            },
            "The plugin changed while this update was being prepared. Preview it again.",
            "installed",
        );

        await releaseWhileMerging(ctx, args.userId, async () => {
            await ctx.db.patchIf("pluginInstalls", args.installId as Id<"pluginInstalls">, {
                // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
                patch: { leaseUntil: Date.now(), status: "installed", targetVersion: install.targetVersion ?? install.version, updatedAt: ctx.now },
                where: { generation },
            });
        });

        return generation;
    });

export const updateSkillChild = internalMutation
    // The same bounds skill creation takes (`skillCreateFields`), written inline because codegen cannot read them through a reference. A file the planner accepted cannot fail here after the install was claimed.
    .input({
        category: v.optional(v.string().max(MAX_LENGTH.short)),
        config: v.optional(v.any()),
        contentHash: v.string().max(128),
        description: v.string().max(MAX_LENGTH.long),
        entryKey: v.string().max(256),
        generation: v.number(),
        icon: v.optional(v.string().max(MAX_LENGTH.url)),
        installId: v.string().max(128),
        instructions: v.string().max(MAX_LENGTH.document),
        name: v.string().max(MAX_LENGTH.short),
        /** The plugin version this update brings: the skill's `source` records it. */
        pluginVersion: v.string().max(32),
        slug: v.string().max(MAX_LENGTH.short),
        tags: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        userId: v.string().max(128),
        variables: v.optional(v.any()),
        version: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);
        // The rewrite can add a history row; an erasure that began after `beginUpdate` must not find one written behind its sweep.
        await refuseWhileErasing(ctx, args.userId);

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        const link = page.find((row) => row.entryKey === args.entryKey && row.kind === "skill");

        if (!link || link.state !== "created") {
            throw new LunoraError("CONFLICT", `The child "${args.entryKey}" is not a linked skill of this plugin`);
        }

        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: markerFor(args.installId, args.entryKey) } });

        if (!skill || skill.userId !== args.userId) {
            throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" is missing`);
        }

        if ((await skillRowHash(skill)) !== link.contentHash) {
            throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" was edited, so it is kept as it is`);
        }

        // Visibility is not part of the content hash. A skill shared beyond its owner is used by others, so it is not rewritten. It
        // stays linked, as an edited skill does: the file still holds its key, so an unlinked skill would be created again next time.
        if (skillVisibility(skill) !== "private") {
            return false;
        }

        // The planned slug gets the same checks skill creation gives it: a reserved or malformed slug is refused, and so is one another skill now holds.
        const slugValidation = validateSlug(args.slug);

        if (!slugValidation.valid) {
            throw new LunoraError("BAD_REQUEST", slugValidation.errors.join(", "));
        }

        await ensureSlugUnique(ctx, skill.userId, args.slug, skill._id);

        // Pending first: if the write below stops, repair sees a child that matches neither hash and knows an update was half done.
        await ctx.db.patch("pluginItems", link._id as Id<"pluginItems">, { pendingHash: args.contentHash });

        // Read again: the reads and writes above gave an owner's edit or share, made on another shard, time to land, and the checks
        // below must see it. The revision is numbered from this row too, the one the version write is guarded against.
        const current = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skill._id } });

        if (!current || (await skillRowHash(current)) !== link.contentHash) {
            throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" was edited, so it is kept as it is`);
        }

        if (skillVisibility(current) !== "private") {
            throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" was shared, so it is kept as it is`);
        }

        // The content a revision records: a change to it is a new version in the skill's history, as an edit by the owner would be.
        const contentChanged =
            args.instructions !== current.instructions ||
            JSON.stringify(args.variables) !== JSON.stringify(current.variables) ||
            JSON.stringify(args.config) !== JSON.stringify(current.config);
        const currentVersion = (current.currentVersion || 1) + (contentChanged ? 1 : 0);

        if (contentChanged) {
            await ctx.db.insert("skillHistory", {
                changeType: "plugin-update",
                config: args.config,
                createdAt: ctx.now,
                instructions: args.instructions,
                note: "Plugin update",
                skillId: skill._id,
                userId: skill.userId,
                variables: args.variables,
                version: currentVersion,
            });
        }

        // The slug is part of the content hash, so the row must take the planned slug or it reads as edited on the next update.
        // The write is conditional on the row just read: an edit or share made on another shard since then moves `updatedAt`, and a
        // write over it would undo that change.
        const changes = {
            category: args.category,
            config: args.config,
            description: args.description,
            icon: args.icon,
            instructions: args.instructions,
            name: args.name,
            // A rewrite ends a set-aside state the skill may still carry (an update that stopped and was never settled).
            pluginSetAsideAt: undefined,
            pluginSetAsideSlug: undefined,
            slug: args.slug,
            // Not part of the content hash: it says which plugin version the skill came from.
            source: { type: "plugin" as const, version: args.pluginVersion },
            tags: args.tags,
            updatedAt: ctx.now,
            variables: args.variables,
            version: args.version,
        };

        // One write: the values and the removal of a field the new version leaves out (so the row matches the hash recorded below),
        // refused by the store when the row's `updatedAt` is no longer the one just read.
        try {
            await patchRow(ctx.db, "skills", current, changes, (previous) => previous.updatedAt === current.updatedAt);
        } catch (error) {
            if (!(error instanceof Error) || !error.message.includes("denied by policy")) {
                throw error;
            }

            throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" changed while it was updated, so it is kept as it is`);
        }

        await invalidateSkillsCache(ctx, skill.userId);

        // The version number is a global write, and the history row above is in the shard transaction, which a later throw rolls
        // back. It goes before the link settles: a throw then leaves the link pending, and the recovery for a missing revision runs.
        // Refused when an owner edit moved the version since the read, so the edit's revision number is never reused or moved back.
        if (contentChanged) {
            try {
                await patchRow(ctx.db, "skills", current, { currentVersion }, (previous) => previous.currentVersion === current.currentVersion);
            } catch (error) {
                if (!(error instanceof Error) || !error.message.includes("denied by policy")) {
                    throw error;
                }

                throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" changed while it was updated, so it is kept as it is`);
            }
        }

        await ctx.db.patch("pluginItems", link._id as Id<"pluginItems">, { contentHash: args.contentHash, pendingHash: "" });

        return true;
    });

export const finishUpdate = internalMutation
    .input({
        contentHash: v.string().max(128),
        generation: v.number(),
        installId: v.string().max(128),
        /** Some step was skipped or kept: the install takes the new version while a child holds other content, so export must not call it complete. */
        partial: v.boolean(),
        version: v.string().max(32),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        await patchInstallIf(ctx, args.installId as Id<"pluginInstalls">, args.generation, {
            contentHash: args.contentHash,
            // Released: a finished update holds nothing, and a merge waits only on a live lease.
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            leaseUntil: Date.now(),
            partial: args.partial,
            status: "installed",
            updatedAt: ctx.now,
            version: args.version,
        });

        return null;
    });

/** Whether the child a link names is still there, looked up by its marker. */
const childExists = async (ctx: Pick<MutationCtx, "db">, link: { entryKey: string; kind: string }, installId: string): Promise<boolean> => {
    const marker = markerFor(installId, link.entryKey);

    if (link.kind === "skill") {
        return (await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: marker } })) !== null;
    }

    const table = link.kind === "trigger" ? "triggers" : "threads";
    const row = await ctx.db
        .query(table)
        .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
        .first();

    return row !== null;
};

/**
 * Links one `failUpdate` call settles. Each costs up to a few D1 statements (the live hash read of a pending child, the child's own
 * lookup, a patch or delete at two statements each), and an invocation allows about 50.
 */
export const FAIL_LINKS_PER_CALL = 5;

/**
 * An update that stopped on an error. Every child step is one mutation, so each child is either at the old content or the new
 * one, and running the update again finishes what is left. Normally the install goes back to `installed` at its old version and
 * the intent rows of creations that were rolled back are removed. When rows could not be removed or a rate limit kept them
 * (`keepForRepair`, also when set-aside skills could not all be put back), the install is `needs-repair` and holds the new file's hash, so repair accepts the new file to finish them.
 */
export const failUpdate = internalMutation
    .input({
        /** The entry key the previous call stopped at: this call settles the links after it. Unset on the first call. */
        after: v.optional(v.string().max(256)),
        /** The id of the link the previous call stopped at: links may share an entry key, so the cursor is the pair. */
        afterId: v.optional(v.string().max(128)),
        contentHash: v.string().max(128),
        /** The entry keys this update tried to create. A link among them whose child the rollback removed is dropped, so the next update creates it again. */
        createKeys: v.array(v.string().max(256)),
        generation: v.number(),
        installId: v.string().max(128),
        keepForRepair: v.boolean(),
        /** Some child was rewritten, removed, kept, detached or created before the failure, so the old version no longer describes every child. */
        partial: v.boolean(),
        /** The entry keys this update set out to remove or detach. A link among them whose child is gone is dropped, as the step that failed would have. */
        removeKeys: v.optional(v.array(v.string().max(256))),
    })
    // `next` and `nextId` are set while links are left: the caller calls again with them as `after` and `afterId`, and `partial` as the new `partial`.
    .output(v.object({ next: v.optional(v.string()), nextId: v.optional(v.string()), partial: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const install = await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        if (args.keepForRepair) {
            await patchInstallIf(ctx, args.installId as Id<"pluginInstalls">, args.generation, {
                contentHash: args.contentHash,
                partial: true,
                status: "needs-repair",
                updatedAt: ctx.now,
            });

            return { partial: true };
        }

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        // Settled in (entry key, id) order, a few a call, so a bundle with many children never needs more statements than one invocation
        // allows. Links can share an entry key (nothing makes it unique), so the id breaks the tie; one comparison does both the sort and the cursor.
        const compare = (a: { _id: unknown; entryKey: string }, b: { _id: unknown; entryKey: string }): number => {
            if (a.entryKey !== b.entryKey) {
                return a.entryKey < b.entryKey ? -1 : 1;
            }

            if (a._id === b._id) {
                return 0;
            }

            return (a._id as string) < (b._id as string) ? -1 : 1;
        };
        const ordered = page.toSorted(compare).filter((row) => args.after === undefined || compare(row, { _id: args.afterId ?? "", entryKey: args.after }) > 0);
        const batch = ordered.slice(0, FAIL_LINKS_PER_CALL);
        // A failure never clears a partial mark an earlier update, repair or call left.
        let partial = args.partial || install.partial === true;

        for (const row of batch) {
            // A step that stopped between its row write and its link write left a pending hash: a child at the pending content is adopted, one
            // at the installed content or at the person's own edit is cleared, as repair does. A child that was adopted holds new content, so the install is partial.
            if (row.pendingHash && row.state === "created") {
                // A skill is read once: the row whose hash matched is the row `recordMissingRevision` checks for a later edit.
                const skill =
                    row.kind === "skill"
                        ? await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: markerFor(args.installId, row.entryKey) } })
                        : null;
                let live: string;

                if (row.kind === "skill") {
                    live = skill ? await skillRowHash(skill) : "missing";
                } else {
                    live = await liveHashOf(ctx, args.installId, row);
                }

                if (live === row.pendingHash) {
                    // The rewrite's history row may have rolled back with the shard while its content patch stayed.
                    if (skill) {
                        await recordMissingRevision(ctx, skill);
                    }

                    await ctx.db.patch("pluginItems", row._id as Id<"pluginItems">, { contentHash: row.pendingHash, pendingHash: "" });
                    partial = true;
                } else {
                    // Other content than either hash: the person edited the child after the update stopped. It stays at the installed hash, so
                    // it reads as edited and is kept, and the stale pending hash no longer blocks repair or the next update.
                    await ctx.db.patch("pluginItems", row._id as Id<"pluginItems">, { pendingHash: "" });
                }
            }

            // Only the links of this attempt: its intents (an intent has no child yet), the links of the children it created whose
            // rollback removed the child, and those of the children it removed. A link left with no child would read as the owner's
            // removal, and a later version that brings the key back would skip it. The install is released afterwards, so no new
            // update can record links while this runs.
            if (!args.createKeys.includes(row.entryKey) && args.removeKeys?.includes(row.entryKey) !== true) {
                continue;
            }

            if (row.state === "intent" || (row.state === "created" && !(await childExists(ctx, row, args.installId)))) {
                await ctx.db.delete("pluginItems", row._id as Id<"pluginItems">);
            }
        }

        if (ordered.length > batch.length) {
            const last = batch.at(-1)!;

            return { next: last.entryKey, nextId: last._id as string, partial };
        }

        await patchInstallIf(ctx, args.installId as Id<"pluginInstalls">, args.generation, {
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            leaseUntil: Date.now(),
            partial,
            status: "installed",
            // Back at its old version: the failed target no longer shows as pending (same as the value repair writes).
            ...(install.targetVersion !== undefined && { targetVersion: install.version }),
            updatedAt: ctx.now,
        });

        return { partial };
    });

/**
 * Rewrites one unedited trigger of any type to the new version's content. Every field the entry hash covers is stored the way
 * trigger creation stores it, and the same checks run. The trigger is switched off: a changed trigger must be read and re-enabled
 * by the person, so new content never runs unseen. When the type stays the same the row is patched, so a webhook keeps its id,
 * URL and secret. When the type changes the old row and its runs are deleted and a new one is created under the same marker in the
 * same mutation; a new webhook's secret is returned once. An edited trigger is refused (`CONFLICT`) and left as it is.
 */
export const updateTriggerChild = internalMutation
    .input({
        ...triggerCreateFields,
        contentHash: v.string().max(128),
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        userId: v.string().max(128),
    })
    .output(v.object({ triggerId: v.optional(v.string()), webhookSecret: v.optional(v.string()) }))
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);
        // A type change creates a row and a route; an erasure that began after `beginUpdate` must not find them behind its sweep.
        await refuseWhileErasing(ctx, args.userId);

        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        const link = page.find((row) => row.entryKey === args.entryKey && row.kind === "trigger");

        if (!link || link.state !== "created") {
            throw new LunoraError("CONFLICT", `The child "${args.entryKey}" is not a linked trigger of this plugin`);
        }

        const trigger = await ctx.db
            .query("triggers")
            .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(args.installId, args.entryKey)))
            .first();

        if (!trigger || trigger.userId !== args.userId) {
            throw new LunoraError("CONFLICT", `The trigger for "${args.entryKey}" is missing`);
        }

        if ((await triggerRowHash(trigger)) !== link.contentHash) {
            throw new LunoraError("CONFLICT", `The trigger for "${args.entryKey}" was edited, so it is kept as it is`);
        }

        const { contentHash, entryKey, installId, userId, ...fields } = args; // `fields` also holds `generation`, which no write below reads
        const type = triggerTypeSchema.parse(fields.type);
        const linkId = link._id as Id<"pluginItems">;

        const { filters, webhookSignatureScheme } = webhookSetup(fields, type);

        // The signature scheme is fixed when the secret is made, so a webhook whose scheme changes is replaced, with a new secret, as a type change is.
        const schemeChanged = type === "webhook" && (trigger.webhookSignatureScheme ?? "timestamped") !== webhookSignatureScheme;

        if (trigger.type !== type || schemeChanged) {
            if (type === "webhook") {
                // A new webhook's secret outlives the sign-in.
                await requireLiveSignIn(ctx);
            }

            // Pending first, as for any rewrite. The new trigger is made before the old one goes.
            await ctx.db.patch("pluginItems", linkId, { pendingHash: contentHash });

            const created = await insertTrigger(
                ctx,
                { now: ctx.now, organizationId: trigger.organizationId, userId },
                { ...fields, type },
                {
                    pluginInstallId: installId,
                    pluginMarker: markerFor(installId, entryKey),
                },
                // Two writes follow: the new route is written by a job that commits with the shard, so a throw leaves no route behind.
                { routeInJob: true },
            );

            // The old route goes in a job that runs once this mutation commits, so a throw here rolls the old trigger back with its route.
            await deleteTriggerRows(ctx, trigger._id as Id<"triggers">, { routeInJob: true });

            // The link names the new row: export and the account data export find the child by this id. It is the last global write: a
            // throw before it leaves the link pending, which `failUpdate` and repair settle, and the shard rolls back to the old trigger.
            await ctx.db.patch("pluginItems", linkId, { contentHash, itemId: created.triggerId, pendingHash: "" });

            // A replacement webhook is created disabled and its route is written by a job queued just above (retried), so its URL answers
            // once that job has run, which is before anyone can enable the trigger in practice; until then a delivery gets a 404.
            return { triggerId: created.triggerId, ...(created.plaintextSecret !== undefined && { webhookSecret: created.plaintextSecret }) };
        }

        // The checks creation makes, on the state the row ends up in.
        await assertCustomModelRunnable(ctx, fields.model, userId);

        const timezone = fields.timezone?.trim() || undefined;

        if (timezone !== undefined) {
            assertTimeZone(timezone);
        }

        if (fields.cronExpression !== undefined || type === "schedule") {
            assertCronExpression(fields.cronExpression ?? "");
        }

        const bot = fields.botId ? await ctx.runQuery(internal.bots.functions.getBotForRun, { botId: fields.botId, userId }) : null;

        if (fields.botId && !bot) {
            throw new LunoraError("NOT_FOUND", "Bot not found");
        }

        if (bot) {
            await assertCustomModelRunnable(ctx, bot.model, userId);
        }

        assertBotRoutineOptions({ botComputer: fields.botComputer === true, botId: fields.botId, quietWhenEmpty: fields.quietWhenEmpty === true, type });

        const eventSource = await checkedEventSource(ctx, fields.eventSource, type, userId, ctx.now);
        // Stored cleaned, the way trigger creation stores it, which is also what the entry hash is computed over.
        const inputTemplate = cleanPromptField(fields.inputTemplate, "The input");

        assertWebhookTemplateFits(type, inputTemplate);

        const systemPrompt = cleanPromptField(fields.systemPrompt, "The system prompt");

        await ctx.db.patch("pluginItems", linkId, { pendingHash: contentHash });

        // Watching something else forgets the old baseline. The trigger is switched off, so enabling arms it again.
        const sourceChanged = type === "event" && eventSource !== undefined && watchesSomethingElse(trigger.eventSource, eventSource);
        const scheduleChanged = type === "schedule" && (fields.cronExpression !== trigger.cronExpression || timezone !== trigger.timezone);

        // A field the new version leaves out is removed, so the row matches the hash recorded below.
        await patchRow(ctx.db, "triggers", trigger, {
            botComputer: fields.botComputer === true ? true : undefined,
            botId: fields.botId as Id<"bots"> | undefined,
            cronExpression: fields.cronExpression,
            description: fields.description,
            enabled: false,
            eventSource,
            filters,
            inputTemplate,
            model: fields.model,
            name: fields.name,
            quietWhenEmpty: fields.quietWhenEmpty === true ? true : undefined,
            searchMode: fields.searchMode,
            systemPrompt,
            timezone,
            timezoneMode: undefined,
            updatedAt: ctx.now,
            webhookSignatureScheme,
            // A changed schedule must not keep the due time of the old one: undefined removes it, and enabling recomputes it. An unchanged schedule keeps it.
            ...((scheduleChanged || sourceChanged) && { nextTriggerAt: undefined }),
            ...(sourceChanged && { eventState: {} }),
        });

        await ctx.db.patch("pluginItems", linkId, { contentHash, pendingHash: "" });

        return {};
    });

/** The child's link, by its entry key, after the generation check. An entry key carries its kind (`skill:analyst`), so it names one link. */
const linkFor = async (ctx: Pick<MutationCtx, "db">, installId: string, entryKey: string) => {
    const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });

    return page.find((row) => row.entryKey === entryKey);
};

/**
 * Sets an unedited, private skill that the new version drops aside, so a create can take its slug and its place under the free limit.
 * The row keeps its id, stats and history; the normal removal after the creates deletes it, and `failUpdate` puts it back. The slug is
 * part of the content hash, so the link's hash is written for the moved slug in the same bracket (pending first); otherwise the later
 * removal would read the skill as edited. `false` when the skill is not sure to go (edited, shared, named by a group chat, in flight).
 */
export const setAsideChild = internalMutation
    .input({
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        userId: v.string().max(128),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: markerFor(args.installId, args.entryKey) } });

        if (!link || link.kind !== "skill" || link.state !== "created" || link.pendingHash || !skill || skill.userId !== args.userId) {
            return false;
        }

        if (skill.pluginSetAsideAt !== undefined) {
            return true;
        }

        const firstHash = await skillRowHash(skill);

        if (
            firstHash !== link.contentHash ||
            skillVisibility(skill) !== "private" ||
            (await groupUsing(ctx, skill._id as string, args.userId)) ||
            // A rated skill is detached, not deleted, when it goes (`removeChild`), so it would not free the slot the exemption assumes.
            (await hasRatings(ctx, skill._id))
        ) {
            return false;
        }

        // The checks above took a while on the plugin's shard: the slugs come from the row as it is now, and an owner edit since the first
        // read refuses the move instead of being replaced by it.
        const fresh = await currentSkill(ctx, skill);

        // `updatedAt` alone misses an edit in the same millisecond, so the content hash is compared too.
        if (fresh === null || fresh.updatedAt !== skill.updatedAt || (await skillRowHash(fresh)) !== firstHash) {
            throw new LunoraError("CONFLICT", "The skill changed while it was set aside. Preview the update again.");
        }

        const slug = setAsideSlug(fresh.slug, ctx.now, fresh._id);
        const moved = await skillRowHash({ ...fresh, slug });
        const linkId = link._id as Id<"pluginItems">;

        await ctx.db.patch("pluginItems", linkId, { pendingHash: moved });

        if (!(await patchSkillIfCurrent(ctx, fresh, { pluginSetAsideAt: ctx.now, pluginSetAsideSlug: fresh.slug, slug }))) {
            await ctx.db.patch("pluginItems", linkId, { pendingHash: "" });

            throw new LunoraError("CONFLICT", "The skill changed while it was set aside. Preview the update again.");
        }

        await ctx.db.patch("pluginItems", linkId, { contentHash: moved, pendingHash: "" });
        await invalidateSkillsCache(ctx, skill.userId);

        return true;
    });

/**
 * Puts back, a few skills a call, the skills this update set aside, for a failed update whose creates did not commit. It needs only
 * the generation, not a live lease: a lapsed lease with the same generation means nobody took the install over, the writes only undo
 * `setAsideChild`, and a repair or uninstall that did take it over has bumped the generation, which refuses this call. The action calls
 * it again while `more` is true.
 */
export const restoreSetAside = internalMutation
    .input({ generation: v.number(), installId: v.string().max(128) })
    .output(v.object({ more: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        // The conditional write fences the batch: a takeover that bumped the generation or moved the status makes it refuse.
        await patchInstallIf(ctx, args.installId as Id<"pluginInstalls">, args.generation, { updatedAt: ctx.now }, STALE, "updating");

        return await restoreSetAsideBatch(ctx, args.installId);
    });

/**
 * Removes an unedited child that the new version no longer has: its row, then its link. A child whose content is not what was
 * installed is refused here too, so the check does not depend on the diff having been current. A skill that a group chat still
 * names, or one shared beyond its owner, is kept (the result is `false`), so the group keeps its participant; it is detached (marker cleared, link deleted), so the plugin no longer holds a child its file lacks.
 */
export const removeChild = internalMutation
    .input({
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        userId: v.string().max(128),
    })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);

        if (!link) {
            return true;
        }

        if (link.kind === "skill") {
            const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: markerFor(args.installId, args.entryKey) } });

            if (skill && skill.userId === args.userId) {
                if ((await skillRowHash(skill)) !== link.contentHash) {
                    throw new LunoraError("CONFLICT", `The skill for "${args.entryKey}" was edited, so it is kept`);
                }

                // A skill shared beyond its owner may sit in another person's group chat, on a shard this step cannot scan, and a skill
                // the owner's own group chat names must keep its participant. Either is kept, detached from the plugin that no longer has it.
                if (skillVisibility(skill) !== "private" || (await groupUsing(ctx, skill._id as string, args.userId)) || (await hasRatings(ctx, skill._id))) {
                    await detachSkill(ctx, skill);
                    await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);

                    return false;
                }

                // The skill row is the mutation's last global write, so the link stays: if that delete fails, a retry still finds the
                // link and the skill. The caller drops the link next (`dropChildLink`); a retry that finds the skill gone drops it below.
                await deleteSkillRows(ctx, skill._id as Id<"skills">, args.userId);

                return true;
            }
        } else if (link.kind === "trigger") {
            const trigger = await ctx.db
                .query("triggers")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(args.installId, args.entryKey)))
                .first();

            if (trigger && trigger.userId === args.userId) {
                if ((await triggerRowHash(trigger)) !== link.contentHash) {
                    throw new LunoraError("CONFLICT", `The trigger for "${args.entryKey}" was edited, so it is kept`);
                }

                // The link stays, as a skill's does: it is a `.global()` row, so its delete would outlive a rollback of this shard's
                // delete and leave a trigger that runs and belongs to no plugin.
                await deleteTriggerRows(ctx, trigger._id as Id<"triggers">, { routeInJob: true });

                return true;
            }
        } else {
            throw new LunoraError("CONFLICT", `"${args.entryKey}" is a group chat, which is removed through retireGroupChild`);
        }

        await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);

        return true;
    });

/**
 * The second half of removing a skill, or of removing or detaching a trigger: no row holds the child's marker any more, so its link
 * goes. A child that still holds it keeps its link.
 */
export const dropChildLink = internalMutation
    .input({ entryKey: v.string().max(256), generation: v.number(), installId: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);

        if (!link || link.kind === "group") {
            return null;
        }

        const marker = markerFor(args.installId, args.entryKey);
        const child =
            link.kind === "skill"
                ? await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: marker } })
                : await ctx.db
                      .query("triggers")
                      .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
                      .first();

        if (!child) {
            await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);
        }

        return null;
    });

/**
 * Keeps an edited child that the new version no longer has: its marker fields are cleared, so no later sweep finds it, and a
 * trigger is switched off. The link is deleted, so the child is no longer counted as part of the plugin.
 */
export const detachChild = internalMutation
    .input({
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        userId: v.string().max(128),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);

        if (!link) {
            return null;
        }

        const marker = markerFor(args.installId, args.entryKey);

        if (link.kind === "skill") {
            const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: marker } });

            if (skill && skill.userId === args.userId) {
                await detachSkill(ctx, skill);
            }
        } else if (link.kind === "trigger") {
            const trigger = await ctx.db
                .query("triggers")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
                .first();

            if (trigger && trigger.userId === args.userId) {
                // The link stays until this shard's write has committed (`dropChildLink`), for the reason `removeChild` gives.
                await ctx.db.patch("triggers", trigger._id as Id<"triggers">, { enabled: false, pluginInstallId: "", pluginMarker: "" });

                if (trigger.enabled) {
                    await endUnsent(ctx, trigger, SWITCHED_OFF_DELIVERY);
                }

                return null;
            }
        } else {
            throw new LunoraError("CONFLICT", `"${args.entryKey}" is a group chat, which is detached through retireGroupChild`);
        }

        // The link goes with the marker: a detached child is no longer part of the plugin, so a later version that brings the key back creates it afresh.
        await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);

        return null;
    });

/**
 * The plugin's skills by entry key and by id, read from the primary in pages (one statement a page, 25 skills each). A group's
 * participants are mapped through these: the same mapping the live hash uses (`liveHashOf`), so a group rewritten here reads
 * as unedited afterwards.
 */
const pluginSkillMaps = async (ctx: Pick<MutationCtx, "db">, installId: string, userId: string) => {
    const idByKey = new Map<string, string>();
    const keyById = new Map<string, string>();
    let cursor: string | null = null;

    for (;;) {
        const result: { continueCursor?: string | null; isDone: boolean; page: { _id: unknown; pluginMarker?: string; userId: string }[] } =
            await ctx.db.skills.findMany({ consistency: "primary", cursor, where: { pluginInstallId: installId } });

        for (const skill of result.page) {
            const parsed = parseMarker(skill.pluginMarker ?? "");

            if (skill.userId === userId && parsed?.installId === installId) {
                idByKey.set(parsed.entryKey, skill._id as string);
                keyById.set(skill._id as string, parsed.entryKey);
            }
        }

        if (result.isDone || !result.continueCursor) {
            return { idByKey, keyById };
        }

        cursor = result.continueCursor;
    }
};

/** A group thread's live hash: its stored fields, with each participant named by its plugin entry key. */
const groupThreadHash = async (thread: Doc<"threads">, keyById: ReadonlyMap<string, string>): Promise<string> =>
    await groupRowHash(
        {
            debateRounds: thread.groupChat?.debateRounds,
            mode: thread.groupChat?.mode ?? "",
            model: thread.model ?? "",
            participants: thread.groupChat?.participants ?? [],
            synthesizerSkillId: thread.groupChat?.synthesizerSkillId,
            title: thread.title,
        },
        (skillId) => keyById.get(skillId),
    );

/**
 * Whether the owner changed a group chat since the plugin made it: its hashed fields, or a custom system prompt (a plugin group never sets one).
 * A custom system prompt or a published chat (a shared link that must keep working) is the owner's change, whatever the hash says.
 */
const groupThreadEdited = async (thread: Doc<"threads">, link: Doc<"pluginItems">, keyById: ReadonlyMap<string, string>): Promise<boolean> =>
    thread.customSystemPrompt !== undefined || thread.isPublic === true || (await groupThreadHash(thread, keyById)) !== link.contentHash;

/** The group thread a marker names, if it is the owner's. */
const groupThreadFor = async (ctx: Pick<MutationCtx, "db">, installId: string, entryKey: string, userId: string) => {
    const thread = await ctx.db
        .query("threads")
        .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(installId, entryKey)))
        .first();

    return thread && thread.userId === userId ? thread : null;
};

/**
 * Rewrites one unedited group chat to the new version's definition, in place: title, mode, model, participants, synthesizer and
 * debate rounds. The messages stay. Participants are named by entry key and mapped to the plugin's skills here, and are stored the
 * way a new group stores them (`{ addedAt, skillId }`, the options its mode uses), so the entry hash matches the live hash afterwards.
 * A participant that is not a live skill of this plugin, or a group that was edited since the preview, is refused (`CONFLICT`) before
 * anything is written. The link's pending hash brackets the write, as for a skill.
 *
 * D1 statements: the install row, one link read, one read of the plugin's skills per 25 skills, and two link patches.
 */
export const updateGroupChild = internalMutation
    .input({
        contentHash: v.string().max(128),
        debateRounds: v.optional(v.number()),
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        mode: vGroupChatMode,
        model: v.string().max(256),
        /** Entry keys of the participant skills, in order. */
        participantKeys: v.array(v.string().max(256)),
        synthesizerKey: v.optional(v.string().max(256)),
        title: v.string().max(512),
        userId: v.string().max(128),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);
        await refuseWhileErasing(ctx, args.userId);

        const { page: links } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId: args.installId } });
        const link = links.find((row) => row.entryKey === args.entryKey && row.kind === "group");

        if (!link || link.state !== "created") {
            throw new LunoraError("CONFLICT", `The child "${args.entryKey}" is not a linked group chat of this plugin`);
        }

        const thread = await groupThreadFor(ctx, args.installId, args.entryKey, args.userId);

        if (!thread?.groupChat) {
            throw new LunoraError("CONFLICT", `The group chat for "${args.entryKey}" is missing`);
        }

        const { idByKey, keyById } = await pluginSkillMaps(ctx, args.installId, args.userId);

        if (await groupThreadEdited(thread, link, keyById)) {
            throw new LunoraError("CONFLICT", `The group chat for "${args.entryKey}" was edited, so it is kept as it is`);
        }

        const unresolved = [...args.participantKeys, ...(args.synthesizerKey === undefined ? [] : [args.synthesizerKey])].filter((key) => !idByKey.has(key));

        if (unresolved.length > 0) {
            throw new LunoraError(
                "CONFLICT",
                `The group chat "${args.title}" names ${[...new Set(unresolved)].join(", ")}, which is not a skill of this plugin`,
            );
        }

        if (args.participantKeys.length < 2) {
            throw new LunoraError("BAD_REQUEST", "A group chat needs at least two participants");
        }

        const skillIds = args.participantKeys.flatMap((key) => idByKey.get(key) ?? []);
        const synthesizerSkillId = args.synthesizerKey === undefined ? undefined : idByKey.get(args.synthesizerKey);

        const participantError = validateParticipantIds(skillIds, () => true);

        if (participantError) {
            throw new LunoraError("BAD_REQUEST", participantError);
        }

        const options = normalizeGroupOptions({ debateRounds: args.debateRounds, mode: args.mode, skillIds, synthesizerSkillId });

        if ("error" in options) {
            throw new LunoraError("BAD_REQUEST", options.error);
        }

        const linkId = link._id as Id<"pluginItems">;
        const stored = thread.groupChat;
        const addedAt = new Map(stored.participants.map((participant) => [participant.skillId, participant.addedAt]));

        // Pending first: if the write below stops, repair sees a child that matches neither hash and knows an update was half done.
        await ctx.db.patch("pluginItems", linkId, { pendingHash: args.contentHash });

        // A field the new version leaves out is removed (the whole group object is replaced), so the row matches the hash recorded below.
        await patchRow(ctx.db, "threads", thread, {
            groupChat: {
                ...options.options,
                mode: args.mode,
                participants: skillIds.map((skillId) => {
                    return { addedAt: addedAt.get(skillId) ?? ctx.now, skillId };
                }),
                ...(stored.stopRequestedAt !== undefined && { stopRequestedAt: stored.stopRequestedAt }),
            },
            model: args.model,
            title: normalizeGroupTitle(args.title),
        });

        await ctx.db.patch("pluginItems", linkId, { contentHash: args.contentHash, pendingHash: "" });

        return null;
    });

/**
 * Detaches a group chat from the plugin: marker and install id cleared, so no later sweep finds it. It does not touch the plugin's
 * skills the group names (unlike uninstall's `detachKeptGroup`): in an update those skills usually stay in the plugin.
 */
const detachGroupOnly = async (ctx: Pick<MutationCtx, "db">, thread: Doc<"threads"> | null, link: { _id: unknown }): Promise<void> => {
    if (thread) {
        await ctx.db.patch("threads", thread._id as Id<"threads">, { pluginInstallId: "", pluginMarker: "" });
    }

    await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);
};

/**
 * The first half of removing a group chat the new version drops. It says what the action does next:
 *   - `delete`: the group is unedited, empty and has no pins. It stays linked and attached until the action has deleted it in pages
 *     (`deleteAllForThreadIdAsync`, callable only from an action) and calls `dropGroupLink`;
 *   - `kept`: it has messages or pins (or was edited since the preview), so it is detached, with its link, and reported;
 *   - `detached`: the plan said it was edited, so it is detached, with its link;
 *   - `gone`: the thread no longer exists; its link is deleted.
 * A message or pin keeps a group, as at uninstall, and the plugin's skills it names are not detached. The skill removal that follows
 * keeps a skill a kept group still names (`removeChild`).
 *
 * D1 statements: the install row, one link read, one read of the plugin's skills per 25 skills, and the link delete.
 */
export const retireGroupChild = internalMutation
    .input({
        /** The plan detaches the group: it was edited. */
        detach: v.boolean(),
        entryKey: v.string().max(256),
        generation: v.number(),
        installId: v.string().max(128),
        userId: v.string().max(128),
    })
    .output(
        v.object({
            /** For `delete`: the group's fields as judged, which the delete checks again before it starts. */
            fingerprint: v.optional(v.string()),
            outcome: v.union(v.literal("delete"), v.literal("detached"), v.literal("gone"), v.literal("kept")),
            /** The thread to delete, for `delete`. */
            threadId: v.optional(v.string()),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        await heldInstallForShardWrite(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);

        if (!link) {
            return { outcome: "gone" };
        }

        const thread = await groupThreadFor(ctx, args.installId, args.entryKey, args.userId);

        if (!thread) {
            await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);

            return { outcome: "gone" };
        }

        if (args.detach) {
            await detachGroupOnly(ctx, thread, link);

            return { outcome: "detached" };
        }

        const threadId = thread._id as Id<"threads">;
        const message = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
            .first();

        // A pin keeps a group as a message does: its deletion needs a second page, and a stopped action could not find it again.
        const pin = message
            ? undefined
            : await ctx.db
                  .query("threadPins")
                  .withIndex("by_thread", (q) => q.eq("threadId", threadId))
                  .first();

        // The group may have been edited since the preview: it is kept, not deleted.
        let edited = false;

        if (!message && !pin) {
            const { keyById } = await pluginSkillMaps(ctx, args.installId, args.userId);

            // A private share is the owner's change as publishing is: deleting the chat would revoke it.
            edited = (await groupThreadEdited(thread, link, keyById)) || (await threadSharedPrivately(ctx, thread._id, thread));
        }

        if (message || pin || edited) {
            await detachGroupOnly(ctx, thread, link);

            return { outcome: "kept" };
        }

        return { fingerprint: groupFingerprint(thread), outcome: "delete", threadId };
    });

/** The second half of removing a group chat: its thread is deleted, so its link goes. */
export const dropGroupLink = internalMutation
    .input({ entryKey: v.string().max(256), generation: v.number(), installId: v.string().max(128) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await heldInstall(ctx, args.installId as Id<"pluginInstalls">, args.generation);

        const link = await linkFor(ctx, args.installId, args.entryKey);

        if (link) {
            await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);
        }

        return null;
    });
