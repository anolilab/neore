/**
 * Update, step one: the preview. It reads the installed children and the new file, and says what an update would do to each
 * child (`diffUpdate`). It writes nothing. Applying the update is the next step.
 *
 * Every child's live hash is read from its row (`liveHashOf`), so the diff tells an edited skill, trigger or group chat from an
 * unedited one.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalQuery } from "../_generated/server";
import { threadSharedPrivately } from "../chat/group/shared";
import { walkIndexSteps } from "../chat/group/skill-index-backfill";
import { authAction, rateLimit } from "../lib/crpc";
import { requirePluginFeature } from "./gate";
import { requireOwnerShard } from "./owner-shard";
import { hasRatings } from "./set-aside";
import { rethrowUnlessGone } from "./uninstall-action";
import { childOps, importFailure } from "./install-ops";
import { assertSelectionImportable, BundleImportError, runBundleImport } from "../skills/bundle-plan";
import type { PlanEntry } from "../skills/bundle-plan";
import { MAX_LENGTH } from "../lib/validators";
import { planFor } from "../skills/bundle";
import { assertMayMakeWebhooks, assertNoToolConfig, checkPluginFile } from "./install-action";
import { entryHash, incomingEntryHash, skillContent, skillRowHash } from "./entry-hash";
import { skillVisibility } from "../skills/access";
import { indexedGroupNames } from "../chat/group/skill-index";
import { fileEntryKeys, planWithNeededRemovals } from "./early-removal";
import type { SureSkill } from "./early-removal";
import { liveHashOf, pluginSkillsByKey } from "./live-hash";
import type { SkillKeyCache } from "./live-hash";
import { diffUpdate, isDowngrade, markerFor } from "./logic";
import type { UpdateAction } from "./logic";
import { countKinds, describeUpdate } from "./update-preview";
import type { PreviewChild } from "./update-preview";
import { vPluginItemKind } from "./validators";

type GroupDeleteCursor = { cursor?: string; deltaCursor?: string; messagesDone: boolean; pinsDone: boolean; streamOrder?: number; streamsDone: boolean };

const vAction = v.union(v.literal("create"), v.literal("delete"), v.literal("detach"), v.literal("keep-edited"), v.literal("same"), v.literal("update"));

/** Calls the failure cleanup may make (`FAIL_LINKS_PER_CALL` links each): far past any bundle, so a loop that never ends cannot hold the action. */
const FAIL_UPDATE_MAX_CALLS = 60;

const vSchedulePoint = v.object({ cron: v.string(), timezone: v.string() });
const previewStepFields = {
    action: vAction,
    entryKey: v.string(),
    kind: vPluginItemKind,
    /** Set when the step makes a webhook with a new URL; its secret is shown once, after the update. */
    newWebhook: v.optional(v.boolean()),
    /** Why, where the action is not the obvious one: kept because edited, detached, a group rewritten or kept, a type change. */
    reason: v.optional(v.string()),
    schedule: v.optional(v.object({ from: vSchedulePoint, to: vSchedulePoint })),
    title: v.string(),
};

/** The installed plugin and, for each child, the hash it was installed with and its live hash now. */
export const loadInstalledForUpdate = internalQuery
    .input({ pluginSlug: v.string().max(64), userId: v.string().max(128) })
    .output(
        v.union(
            v.null(),
            v.object({
                children: v.array(
                    v.object({
                        contentHash: v.string(),
                        /** A trigger child's stored cron expression and time zone; empty for any other kind or a missing row. */
                        cronExpression: v.string(),
                        currentHash: v.string(),
                        entryKey: v.string(),
                        /** A group chat child with a message or a pin: an update that drops it keeps it. */
                        hasMessages: v.boolean(),
                        /** A rated skill: removal always keeps it, detached. */
                        keptOnRemoval: v.boolean(),
                        kind: vPluginItemKind,
                        /** A group chat child the owner shared privately (a live invite, grant, organization share or guest link): an update that drops it keeps it. */
                        sharedPrivately: v.boolean(),
                        timezone: v.string(),
                        /** The child's name as it is now (empty for a missing row), for the preview. */
                        title: v.string(),
                        /** A trigger child's stored type; empty for any other kind or a missing row. */
                        triggerType: v.string(),
                        /** A webhook child's stored signature scheme; empty for any other. */
                        webhookScheme: v.string(),
                    }),
                ),
                generation: v.number(),
                installId: v.string(),
                ownSlugs: v.array(v.object({ entryKey: v.string(), slug: v.string() })),
                /** The skills that exist now, by entry key: a group chat's participants must be among them or among the new skills. */
                skillIds: v.array(v.object({ entryKey: v.string(), skillId: v.string() })),
                status: v.string(),
                /** Skills that are sure to go if a file drops them: created, idle, unedited, private, and named by no group chat (index complete). */
                sureToGo: v.array(v.object({ entryKey: v.string(), slug: v.string() })),
                version: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        // The children's live hashes are read from the owner's shard. On another shard every child would read as missing,
        // so the preview would call it edited and an update would detach it.
        requireOwnerShard(args.userId, "update");

        const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug: args.pluginSlug, userId: args.userId } });

        if (!install) {
            return null;
        }

        const installId = install._id as string;
        const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
        const children: (PreviewChild & { contentHash: string })[] = [];
        const ownSlugs: { entryKey: string; slug: string }[] = [];
        const skillIds: { entryKey: string; skillId: string }[] = [];
        const sureToGo: SureSkill[] = [];

        const skillKeys: SkillKeyCache = new Map();
        const skills = await pluginSkillsByKey(ctx, installId);

        // Every skill of the install is known before the first group chat is hashed, so a group's participants never read a skill.
        for (const [entryKey, skill] of skills) {
            skillKeys.set(skill._id as string, entryKey);
        }

        for (const link of page) {
            let currentHash: string;

            if (link.kind === "skill") {
                // The row gives the live hash, the slug and the visibility.
                const skill = skills.get(link.entryKey);

                currentHash = skill ? await skillRowHash(skill) : "missing";

                if (skill) {
                    skillKeys.set(skill._id as string, link.entryKey);
                    ownSlugs.push({ entryKey: link.entryKey, slug: skill.slug });
                    skillIds.push({ entryKey: link.entryKey, skillId: skill._id as string });

                    // Visibility is not in the content hash: a skill shared beyond its owner reads as edited, so the diff keeps it.
                    if (skillVisibility(skill) !== "private") {
                        currentHash = "shared";
                    }

                    if (
                        link.state === "created" &&
                        !link.pendingHash &&
                        skill.userId === args.userId &&
                        currentHash === link.contentHash &&
                        skill.pluginSetAsideAt === undefined &&
                        (await indexedGroupNames(ctx, args.userId, skill._id as string)) === false &&
                        !(await hasRatings(ctx, skill._id))
                    ) {
                        sureToGo.push({ entryKey: link.entryKey, slug: skill.slug });
                    }
                }
            } else {
                currentHash = await liveHashOf(ctx, installId, link, skillKeys, skills);
            }

            let triggerType = "";
            let cronExpression = "";
            let timezone = "";
            let title = link.kind === "skill" ? (skills.get(link.entryKey)?.name ?? "") : "";
            let webhookScheme = "";
            let hasMessages = false;
            let sharedPrivately = false;
            let keptOnRemoval = false;

            // Ratings are the one reason `removeChild` always keeps a skill; a group chat's use is decided when the update runs.
            const linkedSkill = link.kind === "skill" ? skills.get(link.entryKey) : undefined;

            if (linkedSkill) {
                keptOnRemoval = await hasRatings(ctx, linkedSkill._id);
            }

            if (link.kind === "trigger") {
                const trigger = await ctx.db
                    .query("triggers")
                    .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(installId, link.entryKey)))
                    .first();

                triggerType = trigger?.type ?? "";
                cronExpression = trigger?.cronExpression ?? "";
                timezone = trigger?.timezone ?? "";
                title = trigger?.name ?? "";
                webhookScheme = trigger?.type === "webhook" ? (trigger.webhookSignatureScheme ?? "timestamped") : "";
            } else if (link.kind === "group") {
                const thread = await ctx.db
                    .query("threads")
                    .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", markerFor(installId, link.entryKey)))
                    .first();

                title = thread?.title ?? "";

                if (thread) {
                    const threadId = thread._id as Id<"threads">;
                    const message = await ctx.db
                        .query("messages")
                        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
                        .first();

                    hasMessages =
                        message !== null ||
                        (await ctx.db
                            .query("threadPins")
                            .withIndex("by_thread", (q) => q.eq("threadId", threadId))
                            .first()) !== null;
                    sharedPrivately = await threadSharedPrivately(ctx, threadId, thread);
                }
            }

            children.push({
                contentHash: link.contentHash,
                cronExpression,
                currentHash,
                entryKey: link.entryKey,
                hasMessages,
                keptOnRemoval,
                kind: link.kind,
                sharedPrivately,
                timezone,
                title,
                triggerType,
                webhookScheme,
            });
        }

        return { children, generation: install.generation, installId, ownSlugs, skillIds, status: install.status, sureToGo, version: install.version };
    });

export const previewUpdate = authAction
    .input({ markdown: v.sensitive(v.string().max(MAX_LENGTH.document)) })
    .use(rateLimit("skills/bundle"))
    .output(
        v.object({
            /** The hash of the verified body, slug and version; `updatePlugin` takes it back as `contentHash`. */
            contentHash: v.string(),
            downgrade: v.boolean(),
            generation: v.number(),
            installedVersion: v.string(),
            installId: v.string(),
            plan: v.array(v.object({ ...previewStepFields })),
            /** For a downgrade: the children it rewrites or removes. Empty otherwise. */
            replaces: v.array(v.object({ ...previewStepFields })),
            targetVersion: v.string(),
        }),
    )
    .action(async ({ args, ctx }) => {
        if (ctx.user.activeOrganization) {
            throw new LunoraError("UNPROCESSABLE", "Organization plugin installs are not available yet");
        }

        requirePluginFeature(ctx.user.userId, "plugins");

        const { confirmHash, header } = await checkPluginFile(args.markdown);
        const installed = await ctx.runQuery(internal.plugins.update.loadInstalledForUpdate, {
            pluginSlug: header.slug,
            userId: ctx.user.userId,
        });

        if (!installed) {
            throw new LunoraError("NOT_FOUND", `The plugin "${header.slug}" is not installed`);
        }

        if (installed.status !== "installed") {
            throw new LunoraError("CONFLICT", `The plugin "${header.slug}" is ${installed.status}, not installed. Repair it first.`);
        }

        const { entries } = await planWithNeededRemovals(
            installed.sureToGo,
            fileEntryKeys(args.markdown),
            installed.children,
            async (freedSlugs) => await planFor(ctx, args.markdown, undefined, { freedSlugs, ownSlugs: installed.ownSlugs }),
        );

        assertNoToolConfig(entries);
        const incoming = await Promise.all(
            entries.map(async (entry) => {
                return { contentHash: await incomingEntryHash(entry), entryKey: entry.key, kind: entry.kind };
            }),
        );
        const plan: { action: UpdateAction; entryKey: string }[] = diffUpdate(installed.children, incoming);

        assertUpdateApplicable(entries, plan, installed.skillIds, unchangedKeys(installed.children, incoming));
        const downgrade = isDowngrade(installed.version, header.version);
        const described = describeUpdate(plan, entries, installed.children, downgrade);

        return {
            contentHash: confirmHash,
            downgrade,
            generation: installed.generation,
            installedVersion: installed.version,
            installId: installed.installId,
            plan: described.plan,
            replaces: described.replaces,
            targetVersion: header.version,
        };
    });

/** The entry keys whose file entry still hashes as the installed link does: the file leaves them as they are. */
export const unchangedKeys = (
    children: ReadonlyArray<{ contentHash: string; entryKey: string }>,
    incoming: ReadonlyArray<{ contentHash: string; entryKey: string }>,
): Set<string> => {
    const installedHash = new Map(children.map((child) => [child.entryKey, child.contentHash] as const));

    return new Set(incoming.filter((entry) => installedHash.get(entry.entryKey) === entry.contentHash).map((entry) => entry.entryKey));
};

/**
 * The refusals an update makes before it writes anything, shared by the preview and the apply so the preview never promises what
 * the apply would refuse: an entry that cannot be planned, a group chat naming a skill that is gone, and a new item the planner blocked.
 */
export const assertUpdateApplicable = (
    entries: ReadonlyArray<PlanEntry>,
    plan: ReadonlyArray<{ action: UpdateAction; entryKey: string }>,
    skillIds: ReadonlyArray<{ entryKey: string }>,
    unchanged: ReadonlySet<string> = new Set(),
): void => {
    // An entry that cannot be planned (a trigger whose model is gone, for instance) has no content: any step but "same" for it would be
    // skipped while the new version is recorded. An edited one whose file entry is as installed is left alone either way.
    const unplanned = plan.filter((step) => {
        const entry = entries.find((candidate) => candidate.key === step.entryKey);

        return step.action !== "same" && !(step.action === "keep-edited" && unchanged.has(step.entryKey)) && entry !== undefined && entry.plan === undefined;
    });

    if (unplanned.length > 0) {
        throw new LunoraError(
            "BAD_REQUEST",
            unplanned
                .map((step) => {
                    const entry = entries.find((candidate) => candidate.key === step.entryKey);

                    return `${entry?.title ?? step.entryKey}: ${entry?.problems.join(" ") || "it cannot be planned"}`;
                })
                .join(" | "),
        );
    }

    const createKeys = new Set(plan.filter((step) => step.action === "create").map((step) => step.entryKey));

    // A group chat that is created or rewritten names its participants by entry key. One that is not a live skill of the plugin (the
    // person deleted it) or a skill this update creates would leave a broken group, so the update is refused before it writes.
    const liveSkillKeys = new Set(skillIds.map((row) => row.entryKey));
    const brokenGroups = plan.flatMap((step) => {
        const group = entries.find((candidate) => candidate.key === step.entryKey)?.plan;

        if ((step.action !== "create" && step.action !== "update") || group?.kind !== "group") {
            return [];
        }

        const names = [...group.create.participantKeys, ...(group.create.synthesizerKey === undefined ? [] : [group.create.synthesizerKey])];
        const missing = names.filter(
            (key) => !(createKeys.has(key) && entries.find((candidate) => candidate.key === key)?.plan?.kind === "skill") && !liveSkillKeys.has(key),
        );

        return missing.length === 0 ? [] : [`${step.entryKey} names ${[...new Set(missing)].join(", ")}`];
    });

    if (brokenGroups.length > 0) {
        throw new LunoraError(
            "UNPROCESSABLE",
            `A group chat names a skill that is not in the plugin any more (${brokenGroups.join("; ")}). Restore or reinstall that skill, or change the group chat.`,
        );
    }

    // Checked before anything is written: a new item the planner blocked must not be dropped while the new version is recorded.
    if (createKeys.size > 0) {
        assertSelectionImportable(entries, createKeys);
    }
};

/**
 * Applies an update. Changed skills, triggers (schedule or webhook, a type change included) and group chats are rewritten in place, and
 * a skill records the new plugin version as its source; unchanged ones are left alone; an edited child is reported as skipped. A trigger
 * rewrite switches the trigger off; a webhook that a type change (or a signature scheme change) created returns its secret once in
 * `webhookSecrets`; when a later step fails it is not returned, and the person rotates it (`triggers.rotateWebhookSecret`). A group chat
 * rewrite keeps its messages. New children are created (skills, triggers, then new group chats, which name the plugin's skills by
 * entry key), and removed ones deleted or detached: a dropped group chat with no messages or pins is deleted, one that has either is
 * kept and detached from the plugin (and reported as skipped), and a skill such a group still names is kept the way it is for any
 * group chat. The order is: skill rewrites, creates, group rewrites, dropped group chats, dropped skills and triggers, then trigger
 * rewrites (webhook targets last), so a dropped skill is never judged against a group chat that is about to go, and a step that can
 * issue a webhook secret has as few steps after it as possible. An update whose group chat names a skill that does not exist
 * is refused before anything is written. A downgrade needs `confirmDowngrade`. If a step fails, the install goes back to `installed`
 * (or to `needs-repair` when new children were left behind) and the update can be run again; repair does not rewrite a group chat, it
 * marks the install partial, and running the update again finishes the group.
 */
export const updatePlugin = authAction
    .input({
        confirmDowngrade: v.boolean(),
        contentHash: v.string().max(128),
        /** The generation `previewUpdate` returned: the update applies only to the install as that preview saw it. */
        expectedGeneration: v.number(),
        /** The install `previewUpdate` returned: a reinstall starts again at generation 1, so the generation alone does not name it. */
        expectedInstallId: v.string().max(128),
        /** The version `previewUpdate` showed: the body hash leaves out the header, so a changed `pluginVersion` is caught here. */
        expectedVersion: v.string().max(64),
        markdown: v.sensitive(v.string().max(MAX_LENGTH.document)),
    })
    .use(rateLimit("plugins/install"))
    .output(
        v.object({
            applied: v.array(v.string()),
            skipped: v.array(v.object({ action: vAction, entryKey: v.string() })),
            version: v.string(),
            /** The secret of a webhook an update created (its trigger changed type), shown once. */
            webhookSecrets: v.array(v.object({ entryKey: v.string(), id: v.string(), secret: v.string() })),
        }),
    )
    .action(async ({ args, ctx }) => {
        if (ctx.user.activeOrganization) {
            throw new LunoraError("UNPROCESSABLE", "Organization plugin installs are not available yet");
        }

        requirePluginFeature(ctx.user.userId, "plugins");

        const { confirmHash, hash, header } = await checkPluginFile(args.markdown);

        if (confirmHash !== args.contentHash) {
            throw new LunoraError("BAD_REQUEST", "The file is not the one that was previewed. Preview it again before updating.");
        }

        const { userId } = ctx.user;
        const installed = await ctx.runQuery(internal.plugins.update.loadInstalledForUpdate, { pluginSlug: header.slug, userId });

        if (!installed) {
            throw new LunoraError("NOT_FOUND", `The plugin "${header.slug}" is not installed`);
        }

        if (installed.generation !== args.expectedGeneration || installed.installId !== args.expectedInstallId) {
            throw new LunoraError("CONFLICT", "The plugin changed since it was previewed. Preview it again before updating.");
        }

        if (header.version !== args.expectedVersion) {
            throw new LunoraError("CONFLICT", "The file's version is not the one that was previewed. Preview it again before updating.");
        }

        if (isDowngrade(installed.version, header.version) && !args.confirmDowngrade) {
            throw new LunoraError(
                "BAD_REQUEST",
                `This moves "${header.slug}" from ${installed.version} back to ${header.version}. Confirm the downgrade to continue.`,
            );
        }

        const { entries, freed } = await planWithNeededRemovals(
            installed.sureToGo,
            fileEntryKeys(args.markdown),
            installed.children,
            async (freedSlugs) => await planFor(ctx, args.markdown, undefined, { freedSlugs, ownSlugs: installed.ownSlugs }),
        );

        assertNoToolConfig(entries);
        const incoming = await Promise.all(
            entries.map(async (entry) => {
                return { contentHash: await incomingEntryHash(entry), entryKey: entry.key, kind: entry.kind };
            }),
        );
        const plan = diffUpdate(installed.children, incoming);

        assertUpdateApplicable(entries, plan, installed.skillIds, unchangedKeys(installed.children, incoming));

        const createKeys = new Set(plan.filter((step) => step.action === "create").map((step) => step.entryKey));

        const { plan: steps } = describeUpdate(plan, entries, installed.children, false);

        await assertMayMakeWebhooks(ctx, entries, new Set(steps.filter((step) => step.newWebhook === true).map((step) => step.entryKey)));

        // Walks the owner's group-chat index a few steps, so the removals this update makes can answer from it. Before the lease is taken:
        // a failed scheduler hand-off then leaves the install as it was.
        await walkIndexSteps(async (scheduleRest) => await ctx.runMutation(internal.chat.group.skill_index_backfill.advanceIndex, { scheduleRest, userId }));

        const generation = await ctx.runMutation(internal.plugins.update_apply.beginUpdate, {
            expectedGeneration: args.expectedGeneration,
            installId: installed.installId,
            targetVersion: header.version,
            userId,
        });

        const applied: string[] = [];
        const webhookSecrets: { entryKey: string; id: string; secret: string }[] = [];
        let importDone = false;
        // A group chat is deleted and its link is not dropped yet: a failure now cannot go back to the old version, whose link names a gone chat.
        let groupDeletedLinked = false;
        // Dropped skills set aside before any create because a create needs their place or slug: they keep their row, id and history, and the normal
        // removal after the creates deletes them. A failed update puts them back.
        let setAside = false;
        const freedKeys = new Set(freed.map((row) => row.entryKey));
        const skipped: { action: UpdateAction; entryKey: string }[] = [];
        const removals: { action: UpdateAction; entryKey: string }[] = [];
        const groupRewrites: { action: UpdateAction; entryKey: string }[] = [];
        const groupRemovals: { action: UpdateAction; entryKey: string }[] = [];
        const triggerRewrites: { action: UpdateAction; entryKey: string }[] = [];
        const isWebhookEntry = (entryKey: string): boolean => {
            const entry = entries.find((candidate) => candidate.key === entryKey);

            return entry?.plan?.kind === "trigger" && entry.plan.create.type === "webhook";
        };

        try {
            // Before the creates, for the skills a create needs (its slot or slug): they are set aside, so their slug and their place under the limit
            // are free for the new one. A skill that was sure to go and is kept after all (a group chat took it since) stops the update here, with
            // nothing created.
            for (const step of plan) {
                if (step.action !== "delete" || !freedKeys.has(step.entryKey)) {
                    continue;
                }

                const ids = { entryKey: step.entryKey, generation, installId: installed.installId, userId };

                setAside = true;

                const done = await ctx.runMutation(internal.plugins.update_apply.setAsideChild, ids);

                if (!done) {
                    throw new LunoraError("CONFLICT", `The skill for "${step.entryKey}" is in use now, so it was kept. Preview the update again.`);
                }
            }

            for (const step of plan) {
                if (step.action === "same") {
                    continue;
                }

                const entry = entries.find((candidate) => candidate.key === step.entryKey);
                const child = installed.children.find((row) => row.entryKey === step.entryKey);

                if (step.action === "create") {
                    continue;
                }

                if (step.action === "delete" || step.action === "detach") {
                    // Removal cannot be undone, so it waits until the new children are in: a failed create then loses nothing. A group chat
                    // goes first, so a skill it names is not judged against a group that is about to go.
                    if (child?.kind === "group") {
                        groupRemovals.push(step);
                    } else {
                        removals.push(step);
                    }

                    continue;
                }

                if (step.action === "update" && entry?.plan?.kind === "group") {
                    // After the new skills exist: the group may name one of them.
                    groupRewrites.push(step);
                    continue;
                }

                if (step.action === "update" && entry?.plan?.kind === "trigger") {
                    // Last, after every other step: a replaced webhook's new secret is returned only when the update succeeds.
                    triggerRewrites.push(step);
                    continue;
                }

                if (step.action !== "update" || entry?.plan?.kind !== "skill") {
                    skipped.push(step);
                    continue;
                }

                const content = skillContent(entry.plan.create);

                const rewritten = await ctx.runMutation(internal.plugins.update_apply.updateSkillChild, {
                    category: content.category,
                    config: content.config,
                    contentHash: await entryHash(entry),
                    description: content.description,
                    entryKey: step.entryKey,
                    generation,
                    icon: content.icon,
                    installId: installed.installId,
                    instructions: content.instructions,
                    name: content.name,
                    pluginVersion: header.version,
                    slug: content.slug,
                    tags: content.tags,
                    userId,
                    variables: content.variables,
                    version: content.version,
                });

                if (rewritten) {
                    applied.push(step.entryKey);
                } else {
                    skipped.push(step);
                }
            }

            if (createKeys.size > 0) {
                // New skills and triggers are created the way install creates them: intent first, then the create, then the link.
                const hashByKey = new Map(await Promise.all(entries.map(async (entry) => [entry.key, await entryHash(entry)] as const)));
                const created = await runBundleImport(
                    entries,
                    createKeys,
                    childOps(ctx, {
                        generation,
                        installId: installed.installId,
                        intentFor: async (key, kind) =>
                            await ctx.runMutation(internal.plugins.install_steps.recordIntent, {
                                contentHash: hashByKey.get(key) ?? "",
                                entryKey: key,
                                generation,
                                installId: installed.installId,
                                kind,
                                userId,
                            }),
                        isPremium: ctx.user.plan === "premium" || ctx.user.isAdmin === true,
                        plan: ctx.user.plan ?? undefined,
                        userId,
                        version: header.version,
                    }),
                    {
                        keepOnRateLimit: true,
                        // A new group chat may name a skill that already exists: its id is looked up by entry key.
                        knownIds: new Map(installed.skillIds.map((row) => [row.entryKey, row.skillId] as const)),
                    },
                );

                importDone = true;
                applied.push(...created.map((item) => item.key));

                // A new webhook's secret is issued at creation. It is returned with the result, never on a failure.
                for (const item of created) {
                    if (item.webhookSecret !== undefined) {
                        webhookSecrets.push({ entryKey: item.key, id: item.id, secret: item.webhookSecret });
                    }
                }
            }

            for (const step of groupRewrites) {
                const group = entries.find((candidate) => candidate.key === step.entryKey);

                if (group?.plan?.kind !== "group") {
                    continue;
                }

                const { debateRounds, mode, model, participantKeys, synthesizerKey, title } = group.plan.create;

                await ctx.runMutation(internal.plugins.update_apply.updateGroupChild, {
                    contentHash: await entryHash(group),
                    debateRounds,
                    entryKey: step.entryKey,
                    generation,
                    installId: installed.installId,
                    mode,
                    model,
                    participantKeys,
                    synthesizerKey,
                    title,
                    userId,
                });

                applied.push(step.entryKey);
            }

            for (const step of groupRemovals) {
                const { fingerprint, outcome, threadId } = await ctx.runMutation(internal.plugins.update_apply.retireGroupChild, {
                    detach: step.action === "detach",
                    entryKey: step.entryKey,
                    generation,
                    installId: installed.installId,
                    userId,
                });

                if (outcome === "kept") {
                    // It has messages or pins: kept, detached from the plugin, and reported.
                    skipped.push(step);
                } else if (outcome === "delete" && threadId !== undefined) {
                    // The action owns the pagination, as at uninstall: each incomplete page hands back where it stopped.
                    let next: GroupDeleteCursor | undefined;
                    let kept = false;

                    for (;;) {
                        const page = await ctx
                            .runMutation(internal.agent.threads.deleteAllForThreadIdAsync, {
                                ...next,
                                detachSkills: false,
                                expectedGroupFingerprint: fingerprint,
                                pluginGeneration: generation,
                                pluginInstallId: installed.installId,
                                threadId: threadId as Id<"threads">,
                            })
                            .catch(async (error: unknown) => {
                                await rethrowUnlessGone(ctx, threadId, error);

                                return null;
                            });

                        if (page === null) {
                            break;
                        }

                        if (page.kept === true) {
                            kept = true;
                            break;
                        }

                        if (page.isDone) {
                            break;
                        }

                        if (!page.next) {
                            throw new Error("The group chat deletion stopped without saying where");
                        }

                        next = page.next;
                    }

                    // A message that landed after the check keeps the group (the delete detaches it, as at uninstall): reported, not applied.
                    // Deleted, detached or already gone, the chat no longer matches its link, so a failed link drop leaves the install for repair.
                    groupDeletedLinked = true;
                    await ctx.runMutation(internal.plugins.update_apply.dropGroupLink, { entryKey: step.entryKey, generation, installId: installed.installId });
                    groupDeletedLinked = false;

                    if (kept) {
                        skipped.push(step);
                    } else {
                        applied.push(step.entryKey);
                    }
                } else {
                    applied.push(step.entryKey);
                }
            }

            for (const step of removals) {
                const ids = { entryKey: step.entryKey, generation, installId: installed.installId, userId };

                // A skill that a group chat still names is kept, and reported.
                if (step.action === "delete" && !(await ctx.runMutation(internal.plugins.update_apply.removeChild, ids))) {
                    skipped.push(step);
                    continue;
                }

                if (step.action === "detach") {
                    await ctx.runMutation(internal.plugins.update_apply.detachChild, ids);
                }

                // Counted before its link goes: the child is gone, so a failed link drop leaves the install partial.
                applied.push(step.entryKey);

                // The link goes in its own mutation, after the child's write has committed.
                await ctx.runMutation(internal.plugins.update_apply.dropChildLink, { entryKey: step.entryKey, generation, installId: installed.installId });
            }

            // Webhook targets after the others, so a step that can issue a secret has as few steps after it as possible.
            const webhookLast = triggerRewrites.toSorted((a, b) => Number(isWebhookEntry(a.entryKey)) - Number(isWebhookEntry(b.entryKey)));

            for (const step of webhookLast) {
                const entry = entries.find((candidate) => candidate.key === step.entryKey);

                if (entry?.plan?.kind !== "trigger") {
                    continue;
                }

                const { triggerId, webhookSecret } = await ctx.runMutation(internal.plugins.update_apply.updateTriggerChild, {
                    ...entry.plan.create,
                    contentHash: await entryHash(entry),
                    entryKey: step.entryKey,
                    generation,
                    installId: installed.installId,
                    userId,
                });

                applied.push(step.entryKey);

                // A secret is issued only when a type or scheme change made a new webhook; it is returned once and never logged.
                if (webhookSecret !== undefined && triggerId !== undefined) {
                    webhookSecrets.push({ entryKey: step.entryKey, id: triggerId, secret: webhookSecret });
                }
            }

            await ctx.runMutation(internal.plugins.update_apply.finishUpdate, {
                contentHash: hash,
                generation,
                installId: installed.installId,
                // A skipped or kept child still holds other content than the new version's.
                partial: skipped.length > 0,
                version: header.version,
            });
        } catch (error) {
            // Each child step is one mutation, so what was done stays done and running the update again finishes the rest. A rate limit
            // or a rollback that left rows behind keeps the install for repair, with the new file's hash so repair takes the new file.
            // Once the new children are committed, a later failure must not declare the old version complete: the install is kept for repair with the new file.
            // Repair drops the link of a dropped group whose chat is gone, so a deleted group with its link left keeps the install for it too.
            const keepForRepair = importDone || groupDeletedLinked || (error instanceof BundleImportError && (error.resumable || error.leftBehind.length > 0));

            // The creates did not commit: the skills set aside go back, a few a call. Otherwise they stay set aside and the repair that finishes
            // the update removes them. Not tied to a live lease (see `restoreSetAside`); a failure here leaves them for repair.
            let restoreIncomplete = false;

            if (setAside && !keepForRepair) {
                restoreIncomplete = true;

                for (let call = 0; call < 20; call += 1) {
                    const restored = await ctx
                        .runMutation(internal.plugins.update_apply.restoreSetAside, { generation, installId: installed.installId })
                        .catch(() => undefined);

                    if (restored?.more !== true) {
                        // A throw leaves `restored` unset: skills may still be set aside.
                        restoreIncomplete = restored === undefined;

                        break;
                    }
                }
            }

            // A few links a call: each call says where it stopped until the install is released. A call that throws leaves the install
            // `updating`, as any lost failure step does, for its lease to lapse and repair to finish.
            let failedAfter: string | undefined;
            let failedAfterId: string | undefined;
            let failedPartial = applied.length > 0 || skipped.length > 0 || importDone;

            for (let call = 0; call < FAIL_UPDATE_MAX_CALLS; call += 1) {
                const settled = await ctx
                    .runMutation(internal.plugins.update_apply.failUpdate, {
                        after: failedAfter,
                        afterId: failedAfterId,
                        contentHash: hash,
                        createKeys: [...createKeys],
                        generation,
                        installId: installed.installId,
                        // Skills still set aside keep the install for repair, which puts them back (or removes them with the new file).
                        keepForRepair: keepForRepair || restoreIncomplete,
                        partial: failedPartial,
                        removeKeys: removals.map((step) => step.entryKey),
                    })
                    .catch(() => undefined);

                if (settled?.next === undefined) {
                    break;
                }

                failedAfter = settled.next;
                failedAfterId = settled.nextId;
                failedPartial = settled.partial;
            }

            ctx.log.event("plugins.update_failed", { applied: applied.length, keptForRepair: keepForRepair || restoreIncomplete, skipped: skipped.length });

            // A secret issued before the failure is not sent on the error, which may be logged: the trigger it belongs to is switched
            // off, and `triggers.rotateWebhookSecret` issues a new one.
            throw importFailure(error);
        }

        // Counts only: the result carries webhook secrets, which must not reach a log.
        // Each applied key is counted under what the plan did with it: a create, a rewrite in place, or a removal (a delete or a detach).
        const actionOf = new Map(plan.map((step) => [step.entryKey, step.action]));
        const appliedAs = (...actions: string[]) => countKinds(applied.filter((key) => actions.includes(actionOf.get(key) ?? "")));
        const prefixed = (prefix: string, counts: ReturnType<typeof countKinds>) =>
            Object.fromEntries(Object.entries(counts).map(([kind, count]) => [`${prefix}${kind[0]!.toUpperCase()}${kind.slice(1)}`, count]));

        ctx.log.event("plugins.update", {
            ...prefixed("created", appliedAs("create")),
            ...prefixed("rewritten", appliedAs("update")),
            ...prefixed("removed", appliedAs("delete", "detach")),
            applied: applied.length,
            downgrade: isDowngrade(installed.version, header.version),
            skipped: skipped.length,
            webhookSecrets: webhookSecrets.length,
        });

        return { applied, skipped, version: header.version, webhookSecrets };
    });
