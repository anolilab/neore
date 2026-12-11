/**
 * The plugin tables' erasure for account deletion (called by `gdpr/steps/deletion-steps.ts`). Install rows and their
 * child links are the owner's bookkeeping. The children they point at (skills, triggers, groups) are erased by their
 * own steps, so this removes only the links and the installs.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalQuery, type MutationCtx } from "../_generated/server";
import { type BatchResult, deleteOneByOne } from "../gdpr/batch";

/**
 * Rows per table per call. The tables are `.global()`, so every delete reads its row and then deletes it (two D1 statements) and
 * one invocation allows about 50: three page reads and up to 3 x 7 deletes at two each is 45.
 */
const PAGE = 7;

/** One batch of the person's links, installs and install slots. `hasMore` while either table may hold more; the workflow calls again. */
export const erasePluginsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const { page: items } = await ctx.db.pluginItems.findMany({ consistency: "primary", limit: PAGE, where: { userId } });
    const { page: installs } = await ctx.db.pluginInstalls.findMany({ consistency: "primary", limit: PAGE, where: { userId } });

    const { page: slots } = await ctx.db.pluginInstallSlots.findMany({ consistency: "primary", limit: PAGE, where: { userId } });

    await deleteOneByOne(slots, async (row) => await ctx.db.delete("pluginInstallSlots", row._id));
    await deleteOneByOne(items, async (row) => await ctx.db.delete("pluginItems", row._id));
    await deleteOneByOne(installs, async (row) => await ctx.db.delete("pluginInstalls", row._id));

    return { hasMore: items.length >= PAGE || installs.length >= PAGE || slots.length >= PAGE };
};

/** Rows read per page for the export, installs, links and slots alike. */
const EXPORT_PAGE = 100;

const PHASES = ["i", "t", "s"] as const;

type Phase = (typeof PHASES)[number];

/** The phase a cursor names (`i:` installs, `t:` links, `s:` install slots; none is the start) and that table's own cursor. */
const parseCursor = (cursor: string | undefined): { own: string | null; phase: Phase } => {
    const phase = PHASES.find((name) => cursor?.startsWith(`${name}:`)) ?? "i";
    const own = cursor === undefined ? "" : cursor.slice(2);

    return { own: own === "" ? null : own, phase };
};

/**
 * One page of the person's plugin data for the account export: installs, then links, then install slots. A cursor names its table
 * (`i:`, `t:`, `s:`) and carries that table's own cursor, so each is followed to its end across calls. `readBytes` is
 * the page's size as read, for the export action's read budget. The action reads the pages itself (no workflow step result
 * carries them, which a persisted step caps at 1 MiB). No content hashes: they say nothing about the person.
 * With `peek`, nothing is returned but `hasMore`: whether any row remains from the cursor on, for an export that ran out of budget.
 */
export const collectPluginsForExport = internalQuery
    .input({ cursor: v.optional(v.string().max(600)), peek: v.optional(v.boolean()), userId: v.string() })
    .output(
        v.object({
            continueCursor: v.optional(v.string()),
            hasMore: v.optional(v.boolean()),
            installs: v.array(v.any()),
            items: v.array(v.any()),
            readBytes: v.number(),
            slots: v.array(v.any()),
        }),
    )
    .query(async ({ args: { cursor, peek, userId }, ctx }) => {
        const size = (rows: unknown[]): number => new TextEncoder().encode(JSON.stringify(rows)).byteLength;
        // One call per table: the three `findMany` signatures do not unify, so they are not picked from a map.
        const read = async (phase: Phase, own: string | null, limit: number): Promise<{ continueCursor?: string | null; isDone: boolean; page: unknown[] }> => {
            const options = { consistency: "primary", cursor: own, limit, where: { userId } } as const;

            if (phase === "i") {
                return await ctx.db.pluginInstalls.findMany(options);
            }

            return phase === "t" ? await ctx.db.pluginItems.findMany(options) : await ctx.db.pluginInstallSlots.findMany(options);
        };

        if (peek) {
            const start = parseCursor(cursor);
            const remaining = PHASES.slice(PHASES.indexOf(start.phase));

            for (const phase of remaining) {
                const first = await read(phase, phase === start.phase ? start.own : null, 1);

                if (first.page.length > 0) {
                    return { hasMore: true, installs: [], items: [], readBytes: 0, slots: [] };
                }
            }

            return { hasMore: false, installs: [], items: [], readBytes: 0, slots: [] };
        }

        const { own, phase } = parseCursor(cursor);
        const page = await read(phase, own, EXPORT_PAGE);
        const next = PHASES[PHASES.indexOf(phase) + 1];
        let continueCursor: string | undefined = `${phase}:${page.continueCursor}`;

        if (page.isDone || !page.continueCursor) {
            continueCursor = next === undefined ? undefined : `${next}:`;
        }

        const empty = { continueCursor, installs: [], items: [], readBytes: size(page.page), slots: [] };

        if (phase === "i") {
            return {
                ...empty,
                installs: (page.page as Doc<"pluginInstalls">[]).map((install) => {
                    return {
                        id: install._id,
                        installedAt: install.installedAt,
                        pluginSlug: install.pluginSlug,
                        status: install.status,
                        updatedAt: install.updatedAt,
                        version: install.version,
                    };
                }),
            };
        }

        if (phase === "t") {
            return {
                ...empty,
                items: (page.page as Doc<"pluginItems">[]).map((item) => {
                    return {
                        createdAt: item.createdAt,
                        entryKey: item.entryKey,
                        installId: item.installId,
                        itemId: item.itemId,
                        kind: item.kind,
                        state: item.state,
                    };
                }),
            };
        }

        return {
            ...empty,
            slots: (page.page as Doc<"pluginInstallSlots">[]).map((slot) => {
                return { createdAt: slot.createdAt, pluginSlug: slot.pluginSlug, userId: slot.userId };
            }),
        };
    });
