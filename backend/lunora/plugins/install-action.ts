/**
 * The plugin install procedures: `previewPlugin` (reads a file, writes nothing) and `installPlugin` (creates the children
 * in the import's order, each one intent-first, and links them under the install's generation).
 *
 * The file is checked twice: its header hash must match its body, and its body, slug and version must match the hash the preview
 * returned, so an install never runs on a file nobody previewed.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { ActionCtx } from "../_generated/server";
import { authAction, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { parseBundleMarkdown } from "../skills/bundle-format";
import { planFor } from "../skills/bundle";
import type { PlanEntry } from "../skills/bundle-plan";
import { assertSelectionImportable, BundleImportError, runBundleImport } from "../skills/bundle-plan";
import { entryHash } from "./entry-hash";
import { requirePluginFeature } from "./gate";
import { childOps, importFailure } from "./install-ops";
import { bodyHash, confirmationHash } from "./logic";

/** Ten minutes: the longest a claimed install may run before another attempt may start. */
const INSTALL_CLAIM_TTL_MS = 10 * 60 * 1000;
const INSTALL_CLAIM_SCOPE = "plugin-install";

const vKind = v.union(v.literal("skill"), v.literal("trigger"), v.literal("group"));

const TOOL_CONFIG_KEYS = ["additionalTools", "disabledTools"] as const;

/** Whether a skill's config adds or removes tools. A plugin skill may not: its tools are the person's, not its author's. */
export const refusesToolConfig = (config: unknown): boolean => {
    if (typeof config !== "object" || config === null) {
        return false;
    }

    return TOOL_CONFIG_KEYS.some((key) => {
        const value = Reflect.get(config, key);

        return Array.isArray(value) && value.length > 0;
    });
};

/** Refuses a plugin whose skills set tools, naming the first one. */
export const assertNoToolConfig = (entries: ReadonlyArray<{ plan?: { create?: unknown; kind: string }; title: string }>): void => {
    const offender = entries.find(
        (entry) => entry.plan?.kind === "skill" && refusesToolConfig((entry.plan.create as { config?: unknown } | undefined)?.config),
    );

    if (offender) {
        throw new LunoraError("BAD_REQUEST", `"${offender.title}" sets tools. A plugin skill cannot add or remove tools.`);
    }
};

/**
 * Refuses, before anything is written, to make a webhook for a sign-in that may not have its secret. The mutations that make one ask again
 * (`createPluginTrigger`, `updateTriggerChild`); this keeps a plugin from being left half done.
 */
export const assertMayMakeWebhooks = async (
    ctx: Pick<ActionCtx, "runQuery">,
    entries: ReadonlyArray<Pick<PlanEntry, "key" | "plan">>,
    keys: ReadonlySet<string>,
): Promise<void> => {
    if (entries.some(({ key, plan }) => keys.has(key) && plan?.kind === "trigger" && plan.create.type === "webhook")) {
        await ctx.runQuery(internal.auth.sign_in_check.checkLiveSignIn, {});
    }
};

const organizationRefusal = "Organization plugin installs are not available yet";

/**
 * Refuses a file that is not a plugin, or whose body no longer matches its header. Returns the hash of the body, and `confirmHash`:
 * the hash a preview returns and an install or update takes back, which also covers the slug and version the header names.
 */
export const checkPluginFile = async (markdown: string) => {
    const parsed = parseBundleMarkdown(markdown);

    if (!parsed.ok) {
        throw new LunoraError("BAD_REQUEST", parsed.errors.join("; "));
    }

    if (!parsed.bundle.plugin) {
        throw new LunoraError("BAD_REQUEST", "This file is not a plugin. Import it as a bundle instead.");
    }

    const hash = await bodyHash(markdown);

    if (hash !== parsed.bundle.plugin.contentHash) {
        throw new LunoraError("BAD_REQUEST", "The file does not match its own content hash. It was changed after it was made.");
    }

    const { plugin } = parsed.bundle;

    return { confirmHash: await confirmationHash(hash, plugin.slug, plugin.version), hash, header: plugin, name: parsed.bundle.name };
};

export const previewPlugin = authAction
    .input({ markdown: v.sensitive(v.string().max(MAX_LENGTH.document)) })
    .use(rateLimit("skills/bundle"))
    .output(
        v.object({
            contentHash: v.string(),
            items: v.array(
                v.object({
                    /** A group chat's participants (skill names) and synthesizer. */
                    group: v.optional(
                        v.object({
                            debateRounds: v.optional(v.number()),
                            mode: v.string(),
                            model: v.string(),
                            participants: v.array(v.string()),
                            synthesizer: v.optional(v.string()),
                        }),
                    ),
                    key: v.string(),
                    kind: vKind,
                    skill: v.optional(v.object({ description: v.string(), instructions: v.string(), model: v.optional(v.string()), name: v.string() })),
                    title: v.string(),
                    /** A schedule trigger's cron and timezone, or `type: "webhook"` (its secret does not exist until install). */
                    trigger: v.optional(
                        v.object({
                            description: v.optional(v.string()),
                            filters: v.array(v.string()),
                            model: v.string(),
                            schedule: v.optional(v.string()),
                            systemPrompt: v.optional(v.string()),
                            task: v.optional(v.string()),
                            timezone: v.optional(v.string()),
                            type: v.union(v.literal("schedule"), v.literal("webhook")),
                        }),
                    ),
                    warnings: v.array(v.string()),
                }),
            ),
            name: v.string(),
            pluginSlug: v.string(),
            pluginVersion: v.string(),
        }),
    )
    .action(async ({ args, ctx }) => {
        if (ctx.user.activeOrganization) {
            throw new LunoraError("UNPROCESSABLE", organizationRefusal);
        }

        requirePluginFeature(ctx.user.userId, "plugins");

        const { confirmHash, header, name } = await checkPluginFile(args.markdown);
        const { entries } = await planFor(ctx, args.markdown, undefined, { selectAll: true });

        assertNoToolConfig(entries);
        // The rules install applies: a preview that lists an entry install would refuse is refused here, naming the problem.
        assertSelectionImportable(entries, new Set(entries.map((entry) => entry.key)));

        return {
            contentHash: confirmHash,
            items: entries.map((entry) => {
                const { group, skill, trigger } = entry.view;

                return {
                    key: entry.key,
                    kind: entry.kind,
                    title: entry.title,
                    warnings: entry.warnings,
                    ...(group && { group }),
                    ...(skill && { skill: { description: skill.description, instructions: skill.instructions, model: skill.model, name: skill.name } }),
                    ...(trigger && {
                        trigger: {
                            description: trigger.description,
                            filters: trigger.filters,
                            model: trigger.model,
                            schedule: trigger.schedule,
                            systemPrompt: trigger.systemPrompt,
                            task: trigger.task,
                            timezone: trigger.timezone,
                            type: trigger.type,
                        },
                    }),
                };
            }),
            name,
            pluginSlug: header.slug,
            pluginVersion: header.version,
        };
    });

export const installPlugin = authAction
    .input({
        contentHash: v.string().max(128),
        markdown: v.sensitive(v.string().max(MAX_LENGTH.document)),
    })
    .use(rateLimit("plugins/install"))
    .output(
        v.object({
            installId: v.string(),
            items: v.array(v.object({ id: v.string(), key: v.string(), kind: vKind, title: v.string(), webhookSecret: v.optional(v.string()) })),
        }),
    )
    .action(async ({ args, ctx }) => {
        if (ctx.user.activeOrganization) {
            throw new LunoraError("UNPROCESSABLE", organizationRefusal);
        }

        requirePluginFeature(ctx.user.userId, "plugins");

        const { confirmHash, hash, header } = await checkPluginFile(args.markdown);

        if (confirmHash !== args.contentHash) {
            throw new LunoraError("BAD_REQUEST", "The file is not the one that was previewed. Preview it again before installing.");
        }

        const { userId } = ctx.user;
        const claimKey = `${userId}:${header.slug}`;
        const claimedAt = await ctx.runMutation(internal.lib.claim_once.claimKeyFenced, {
            key: claimKey,
            scope: INSTALL_CLAIM_SCOPE,
            ttlMs: INSTALL_CLAIM_TTL_MS,
            userId,
        });

        if (claimedAt === null) {
            throw new LunoraError("CONFLICT", `The plugin "${header.slug}" is already being installed.`);
        }

        try {
            const { entries } = await planFor(ctx, args.markdown, undefined, { selectAll: true });

            assertNoToolConfig(entries);
            const selected = new Set(entries.map((entry) => entry.key));
            const hashByKey = new Map(await Promise.all(entries.map(async (entry) => [entry.key, await entryHash(entry)] as const)));

            assertSelectionImportable(entries, selected);
            await assertMayMakeWebhooks(ctx, entries, selected);

            const { generation, installId } = await ctx.runMutation(internal.plugins.install_steps.createInstallRow, {
                contentHash: hash,
                pluginSlug: header.slug,
                userId,
                version: header.version,
            });

            const plan = ctx.user.plan ?? undefined;
            const isPremium = plan === "premium" || ctx.user.isAdmin === true;

            const ops = childOps(ctx, {
                generation,
                installId,
                intentFor: async (key, kind) =>
                    await ctx.runMutation(internal.plugins.install_steps.recordIntent, {
                        contentHash: hashByKey.get(key) ?? "",
                        entryKey: key,
                        generation,
                        installId,
                        kind,
                        userId,
                    }),
                isPremium,
                plan,
                userId,
                version: header.version,
            });

            let items: Awaited<ReturnType<typeof runBundleImport>>;

            try {
                items = await runBundleImport(entries, selected, ops, { keepOnRateLimit: true });
            } catch (error) {
                // A rate limit keeps the rows created so far, and repair finishes the rest. Rows the rollback could not remove keep the
                // install as `needs-repair` too; a clean rollback removes it.
                // The cleanup never replaces the import's own error: a cleanup that fails is swallowed, and the install is kept for repair.
                try {
                    if (error instanceof BundleImportError && (error.resumable || error.leftBehind.length > 0)) {
                        await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation, installId });
                    } else {
                        // A few links a call, so a large install stays inside one invocation's D1 queries.
                        let more = true;

                        while (more) {
                            const step = await ctx.runMutation(internal.plugins.install_steps.deleteInstall, { generation, installId });

                            more = step.hasMore;
                        }
                    }
                } catch {
                    await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation, installId }).catch(() => undefined);
                }

                throw importFailure(error);
            }

            // The children exist now: a failure to finish keeps the install and its links (deleting them would orphan the children),
            // and repair finishes it.
            try {
                await ctx.runMutation(internal.plugins.install_steps.finishInstall, { generation, installId });
            } catch (error) {
                await ctx.runMutation(internal.plugins.install_steps.markNeedsRepair, { generation, installId }).catch(() => undefined);

                throw error;
            }

            // Counts only: the result carries a webhook secret, which must not reach a log.
            ctx.log.event("plugins.install", {
                groupChats: items.filter((item) => item.kind === "group").length,
                skills: items.filter((item) => item.kind === "skill").length,
                triggers: items.filter((item) => item.kind === "trigger").length,
            });

            return { installId, items };
        } finally {
            await ctx.runMutation(internal.lib.claim_once.releaseKey, { claimedAt, key: claimKey, scope: INSTALL_CLAIM_SCOPE }).catch(() => undefined);
        }
    });
