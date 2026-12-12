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
 * Links and slots per call. The tables are `.global()`, so every delete reads its row and then deletes it (two D1 statements) and
 * one invocation allows about 50: three page reads, 6 + 6 deletes at two each, and the installs below (39 to 45 in all).
 */
const PAGE = 6;

/** Installs per call: each costs a read of its own links and its delete (3 statements). */
const INSTALL_PAGE = 4;

/**
 * Links a call may delete by their install, beyond the person's own page. A guest merge moves an install's links to the new account
 * before the install itself, so a merge stopped by the erasure leaves links that name the new account on an install of the guest's:
 * the erasure removes them with it, and the install stays until none is left.
 */
const STRAY_LINKS = 3;

/** One batch of the person's links, installs and install slots. `hasMore` while any may remain; the workflow calls again. */
export const erasePluginsForUser = async (ctx: MutationCtx, userId: string): Promise<BatchResult> => {
    const { page: items } = await ctx.db.pluginItems.findMany({ consistency: "primary", limit: PAGE, where: { userId } });
    const { page: installs } = await ctx.db.pluginInstalls.findMany({ consistency: "primary", limit: INSTALL_PAGE + 1, where: { userId } });

    const { page: slots } = await ctx.db.pluginInstallSlots.findMany({ consistency: "primary", limit: PAGE, where: { userId } });

    await deleteOneByOne(slots, async (row) => await ctx.db.delete("pluginInstallSlots", row._id));
    await deleteOneByOne(items, async (row) => await ctx.db.delete("pluginItems", row._id));

    let strayBudget = STRAY_LINKS;
    let installsLeft = installs.length > INSTALL_PAGE;

    for (const install of installs.slice(0, INSTALL_PAGE)) {
        // The links the install names, whoever they now belong to (the person's own were deleted above).
        const { page: strays } = await ctx.db.pluginItems.findMany({
            consistency: "primary",
            limit: strayBudget + 1,
            where: { installId: install._id as string },
        });

        await deleteOneByOne(strays.slice(0, strayBudget), async (row) => await ctx.db.delete("pluginItems", row._id));

        if (strays.length > strayBudget) {
            // The install is the way to these links: it stays until the next call finds the rest.
            installsLeft = true;
            strayBudget = 0;

            continue;
        }

        strayBudget -= strays.length;
        await ctx.db.delete("pluginInstalls", install._id);
    }

    return { hasMore: items.length >= PAGE || installsLeft || slots.length >= PAGE };
};

/** What a row adds in the written file: its lines indented to the depth of the section's arrays, plus the line break and comma around it. */
const rowBytesInFile = (row: unknown): number => new TextEncoder().encode(JSON.stringify(row, null, 2).replaceAll("\n", "\n      ")).byteLength + 8;

/**
 * The plugin section held to `budget` bytes of the export file, installs first, then links, then slots: the rows past it are left out
 * and `truncated` says so, as the other sections do when the file's size limit leaves them less than they read.
 */
export const capPluginsToFile = <Section extends { installs: unknown[]; items: unknown[]; slots: unknown[]; truncated: boolean }>(
    section: Section,
    budget: number,
): Section => {
    let left = budget;
    let cut = section.truncated;
    const keep = (rows: unknown[]): unknown[] => {
        const kept: unknown[] = [];

        for (const row of rows) {
            const bytes = rowBytesInFile(row);

            if (bytes > left) {
                // Once a row does not fit, no later one is kept either, so the section never skips a row in the middle.
                left = 0;
                cut = true;

                return kept;
            }

            left -= bytes;
            kept.push(row);
        }

        return kept;
    };
    const installs = keep(section.installs);
    const items = keep(section.items);
    const slots = keep(section.slots);

    return { ...section, installs, items, slots, truncated: cut };
};

/**
 * Keeps only the links whose install is in the exported install list. A guest merge moves an install's links before the install, so
 * an export that ran between the two reads links of an install it never listed: those are left out and the section is marked cut.
 * An install can also finish between the install read and the slot read: a slot naming an unlisted install stays, without its
 * `installId`, and the section is marked cut.
 */
export const dropLinksOfUnlistedInstalls = <Section extends { installs: unknown[]; items: unknown[]; slots?: unknown[]; truncated: boolean }>(
    section: Section,
): Section => {
    const listed = new Set(section.installs.map((install) => (install as { id?: unknown }).id));
    const items = section.items.filter((item) => {
        const { installId } = item as { installId?: unknown };

        return typeof installId !== "string" || listed.has(installId);
    });
    let slotsCut = false;
    const slots = section.slots?.map((slot) => {
        const { installId, ...rest } = slot as { installId?: unknown };

        if (typeof installId !== "string" || listed.has(installId)) {
            return slot;
        }

        slotsCut = true;

        return rest;
    });

    return items.length === section.items.length && !slotsCut ? section : { ...section, items, ...(slots && { slots }), truncated: true };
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
                return { createdAt: slot.createdAt, installId: slot.installId, pluginSlug: slot.pluginSlug, userId: slot.userId };
            }),
        };
    });
