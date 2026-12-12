/**
 * The read side of personal plugin installs: `listPlugins` (a page of the caller's installs, with counts) and `getPlugin` (one
 * install with its links). Both read only the caller's own rows. Neither is behind the plugin allowlist or the kill switch: a
 * person must always be able to see what they installed, as they can always uninstall it.
 *
 * The install tables are `.global()`, so they are read from the primary and need no owner shard.
 */
import { LunoraError, v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { authQuery } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { vPluginInstallStatus, vPluginItemKind, vPluginItemState } from "./validators";

/** Installs a page returns at most. Each one costs a read of its links, so the page stays inside one invocation's D1 budget. */
const MAX_PAGE = 25;
const DEFAULT_PAGE = 20;
/** Links a read takes a page. An install's links are all read, a page at a time: repeated updates can leave more than a file holds. */
const LINK_PAGE = 100;

const vCounts = v.object({
    /** Links the install gave up on after an update or removal kept the child: not counted in the kinds. */
    detached: v.number(),
    groups: v.number(),
    skills: v.number(),
    triggers: v.number(),
});

const vInstall = v.object({
    counts: vCounts,
    id: v.string(),
    installedAt: v.number(),
    partial: v.boolean(),
    pluginSlug: v.string(),
    status: vPluginInstallStatus,
    targetVersion: v.optional(v.string()),
    updatedAt: v.number(),
    version: v.string(),
});

interface InstallRow {
    _id: unknown;
    installedAt: number;
    partial?: boolean;
    pluginSlug: string;
    status: "installed" | "installing" | "needs-repair" | "uninstalling" | "updating";
    targetVersion?: string;
    updatedAt: number;
    version: string;
}

interface LinkRow {
    entryKey: string;
    itemId?: string;
    kind: "group" | "skill" | "trigger";
    state: "created" | "detached" | "intent" | "updating";
}

const countsOf = (links: ReadonlyArray<LinkRow>) => {
    const counts = { detached: 0, groups: 0, skills: 0, triggers: 0 };

    for (const link of links) {
        if (link.state === "detached") {
            counts.detached += 1;
        } else if (link.kind === "group") {
            counts.groups += 1;
        } else if (link.kind === "skill") {
            counts.skills += 1;
        } else {
            counts.triggers += 1;
        }
    }

    return counts;
};

const readLinks = async (ctx: { db: QueryCtx["db"] }, installId: string, cursor: string | null) =>
    await ctx.db.pluginItems.findMany({ consistency: "primary", cursor, limit: LINK_PAGE, where: { installId } });

const allLinks = async (ctx: { db: QueryCtx["db"] }, installId: string) => {
    const links = [];
    let cursor: string | null = null;

    for (;;) {
        const result: Awaited<ReturnType<typeof readLinks>> = await readLinks(ctx, installId, cursor);

        links.push(...result.page);

        if (result.isDone || !result.continueCursor) {
            return links;
        }

        cursor = result.continueCursor;
    }
};

const summary = (install: InstallRow, links: ReadonlyArray<LinkRow>) => {
    return {
        counts: countsOf(links),
        id: install._id as string,
        installedAt: install.installedAt,
        partial: install.partial === true,
        pluginSlug: install.pluginSlug,
        status: install.status,
        ...(install.targetVersion !== undefined && { targetVersion: install.targetVersion }),
        updatedAt: install.updatedAt,
        version: install.version,
    };
};

export const listPlugins = authQuery
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.document)), limit: v.optional(v.number().int().min(1).max(MAX_PAGE)) })
    .output(v.object({ continueCursor: v.union(v.string(), v.null()), installs: v.array(vInstall), isDone: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const result = await ctx.db.pluginInstalls.findMany({
            consistency: "primary",
            cursor: args.cursor ?? null,
            limit: args.limit ?? DEFAULT_PAGE,
            where: { userId: ctx.user.userId },
        });

        const installs = [];

        for (const install of result.page) {
            const links = await allLinks(ctx, install._id as string);

            // As `getPlugin`: a link the merge has not moved yet still names the other account and is not counted.
            installs.push(
                summary(
                    install,
                    links.filter((link) => link.userId === ctx.user.userId),
                ),
            );
        }

        return { continueCursor: result.continueCursor ?? null, installs, isDone: result.isDone };
    });

export const getPlugin = authQuery
    .input({ installId: v.optional(v.string().max(MAX_LENGTH.id)), pluginSlug: v.optional(v.string().max(64)) })
    .output(
        v.object({
            children: v.array(
                v.object({
                    entryKey: v.string(),
                    itemId: v.optional(v.string()),
                    kind: vPluginItemKind,
                    /** False for a child the install kept after an update or removal and no longer manages. */
                    linked: v.boolean(),
                    state: vPluginItemState,
                }),
            ),
            install: vInstall,
        }),
    )
    .query(async ({ args, ctx }) => {
        if ((args.installId === undefined) === (args.pluginSlug === undefined)) {
            throw new LunoraError("BAD_REQUEST", "Name the plugin by its install id or its slug, not both");
        }

        const { userId } = ctx.user;
        const install =
            args.installId === undefined
                ? await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug: args.pluginSlug as string, userId } })
                : await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: args.installId as Id<"pluginInstalls"> } });

        // Another person's install reads as missing, as a bad id does.
        if (!install || install.userId !== userId) {
            throw new LunoraError("NOT_FOUND", "Plugin not found");
        }

        const links = await allLinks(ctx, install._id as string);

        const own = links.filter((link) => link.userId === userId);

        return {
            children: own.map((link) => {
                return {
                    entryKey: link.entryKey,
                    ...(link.itemId !== undefined && link.itemId !== "" && { itemId: link.itemId }),
                    kind: link.kind,
                    linked: link.state !== "detached",
                    state: link.state,
                };
            }),
            install: summary(install, own),
        };
    });
