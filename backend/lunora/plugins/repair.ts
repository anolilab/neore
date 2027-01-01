/**
 * Repair: finishes an install whose last run stopped part-way. An install is repairable when it is `needs-repair`, or
 * `installing` with an expired lease (its action died before it could say so). Each child that still has an intent row is
 * looked up by its marker. A child that exists is linked (its row becomes `created`). A row marked `created` whose child is
 * gone is put back to `intent`, so the resume path creates it again. A child with a pending hash (an update that stopped on it) is
 * settled from its live content: new content is adopted, anything else keeps the installed hash. When every child is linked and settled the install returns to
 * `installed`; otherwise it stays `needs-repair`, and the missing entries are named.
 *
 * Creating a child that never existed is not done here: that is the resume path (`repair-resume.ts`).
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { liveHashOf, pluginSkillsByKey } from "./live-hash";
import type { PluginSkills, SkillKeyCache } from "./live-hash";
import { requireOwnerShard } from "./owner-shard";
import { recordMissingRevision } from "./pending-history";
import { patchRow } from "../lib/patch";
import { ensureSkillRows } from "../skills/create-skill";
import { patchInstallIf, STALE } from "./held-install";
import { markerFor } from "./logic";
import { detachSkill } from "./set-aside";
import { dropSetAsideSkill, restoreSetAsideBatch } from "./set-aside-settle";
import type { ChildKind } from "./logic";
import { endUnsent, SWITCHED_OFF_DELIVERY } from "../triggers/computer";

/** The id of the child that carries a marker, if it exists and belongs to the owner. */
export const childIdByMarker = async (
    ctx: MutationCtx,
    kind: ChildKind,
    marker: string,
    userId: string,
    skills?: { entryKey: string; skills: PluginSkills },
): Promise<string | undefined> => {
    if (kind === "skill") {
        // With the install's skills read once, a skill link is answered from them with no read.
        const skill = skills ? skills.skills.get(skills.entryKey) : await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: marker } });

        return skill && skill.userId === userId ? (skill._id as string) : undefined;
    }

    const table = kind === "trigger" ? "triggers" : "threads";
    const row = await ctx.db
        .query(table)
        .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
        .first();

    return row && row.userId === userId ? (row._id as string) : undefined;
};

/**
 * A skill found by its marker may belong to a create that stopped before its stats, history or owner row were written (the skill row
 * commits first): completes them, as the create's own retry does. A missing owner row starts off, as a plugin skill's create writes it.
 */
const completeSkillRows = async (ctx: MutationCtx, row: { entryKey: string; kind: ChildKind }, skills: PluginSkills): Promise<void> => {
    const skill = row.kind === "skill" ? skills.get(row.entryKey) : undefined;

    if (skill) {
        await ensureSkillRows(ctx, skill, false);
    }
};

/**
 * The id a skill link's gone skill held, kept for the group remap: an older value is never replaced by a newer one (the older id is
 * the one a group may still name). Other kinds keep none.
 */
const replacedIdOf = (row: { itemId?: string; kind: ChildKind; replacedItemId?: string }): string | undefined =>
    row.kind === "skill" ? row.replacedItemId || row.itemId : row.replacedItemId;

export interface RepairResult {
    /**
     * Webhook triggers found by their marker that this call did not create: their one-time secret may never have reached the
     * owner, who should rotate it. Left out when there are none.
     */
    adoptedWebhooks?: { entryKey: string; id: string }[];
    /** Children an update dropped that stay as the person's own, with the plugin's marker removed. */
    kept: string[];
    linked: number;
    missing: string[];
    /** More dropped children remain than one call handles: call again before anything is created or the install finished. */
    moreDropped: boolean;
    /**
     * A linked child holds other content than the file's entry for it (an update stopped before it rewrote the child). Repair does not
     * rewrite it: the install is marked partial, and running the update again finishes it. Only known when the file's hashes are given.
     */
    outdated: boolean;
    /** Set when nothing is missing but a recreated skill's old id may still be named by a group: the install stays `needs-repair` until the remap ran. */
    remapOwed?: true;
    status: "installed" | "needs-repair";
}

type Link = {
    _id: unknown;
    contentHash: string;
    entryKey: string;
    itemId?: string;
    kind: ChildKind;
    pendingHash?: string;
    state: "created" | "intent";
};

/**
 * Decides each link that has a pending hash from its child's live content: a live hash equal to the pending hash means the
 * write finished (recorded, with its history row if that rolled back); anything else (the installed hash, or an edit by the person
 * since) is cleared, and the child keeps the installed hash. Returns how many links it settled.
 */
const resolvePending = async (ctx: MutationCtx, installId: string, links: Link[], skills: PluginSkills): Promise<number> => {
    let resolved = 0;
    const skillKeys: SkillKeyCache = new Map([...skills].map(([entryKey, skill]) => [skill._id as string, entryKey] as const));

    for (const link of links) {
        if (!link.pendingHash || link.state !== "created") {
            continue;
        }

        const live = await liveHashOf(ctx, installId, link, skillKeys, skills);

        if (live === link.pendingHash) {
            const skill = link.kind === "skill" ? skills.get(link.entryKey) : undefined;

            // The rewrite's history row may have rolled back with the shard while its content patch stayed.
            if (skill) {
                await recordMissingRevision(ctx, skill);
            }

            await ctx.db.patch("pluginItems", link._id as Id<"pluginItems">, { contentHash: link.pendingHash, pendingHash: "" });
        } else {
            // The installed content, or the person's own edit after the update stopped: either way the child keeps the installed hash,
            // so an edit reads as edited and kept, and the stale pending hash cannot hold the install in `needs-repair`.
            await ctx.db.patch("pluginItems", link._id as Id<"pluginItems">, { pendingHash: "" });
        }

        resolved += 1;
    }

    return resolved;
};

/**
 * An update that stopped part-way. Its children are settled the same way as in an interrupted install: a pending hash is
 * decided from the live content, a new child that exists is linked, and an intent whose child was never made is dropped
 * (an update that runs again makes it), and a linked child that is gone goes back to an intent and keeps the install in
 * `needs-repair`, for a plain repair to make again. Otherwise the install returns to `installed` at its OLD version and file hash: whether every
 * step of the target file ran is not recorded, so the update is run again to finish, and it skips what is already done.
 * Repair never runs while the update's lease is live.
 */
const repairStoppedUpdate = async (ctx: MutationCtx, install: Doc<"pluginInstalls">, held: boolean): Promise<RepairResult> => {
    const installId = install._id as string;

    // A skill the stopped update set aside goes back, a few a call: the new file is unknown here, so whether its entry is gone is not.
    // The update run again removes it as a dropped skill.
    const pending = await restoreSetAsideBatch(ctx, installId);

    if (pending.more) {
        return { kept: [], linked: 0, missing: [], moreDropped: true, outdated: false, status: "needs-repair" };
    }

    const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
    const skills = await pluginSkillsByKey(ctx, installId);
    const resolved = await resolvePending(ctx, installId, page as Link[], skills);

    let linked = resolved;
    const missing: string[] = [];

    for (const row of page) {
        const childId = await childIdByMarker(ctx, row.kind, markerFor(installId, row.entryKey), install.userId, { entryKey: row.entryKey, skills });

        if (row.state === "created") {
            // A linked child deleted while the update was stopped goes back to an intent, and the install waits for a plain repair,
            // which makes it again from the install's own file. Left linked, every later update would read it as edited and skip it.
            if (childId === undefined) {
                // `row` is the read from before `resolvePending` cleared the pending hash, so the replace must drop it too.
                await patchRow(ctx.db, "pluginItems", row, { pendingHash: undefined, replacedItemId: replacedIdOf(row), state: "intent" });
                missing.push(row.entryKey);
            }

            continue;
        }

        if (childId === undefined) {
            await ctx.db.delete("pluginItems", row._id as Id<"pluginItems">);
            continue;
        }

        await completeSkillRows(ctx, row, skills);
        await ctx.db.patch("pluginItems", row._id as Id<"pluginItems">, { itemId: childId, state: "created" });
        linked += 1;
    }

    const status = missing.length === 0 ? "installed" : "needs-repair";

    // One conditional write on the generation and status read at the start, so a concurrent claim is never overwritten (`STALE_LEASE`).
    // The file hash stays the old file's, so the version stays the old one: a later repair must not promote it to the target. The target
    // version is set equal to the version, which reads as none.
    await patchInstallIf(
        ctx,
        install._id as Id<"pluginInstalls">,
        install.generation,
        {
            generation: install.generation + 1,
            // Some child may hold the target's content while the version stays the old one: export must not call the install complete.
            partial: true,
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            ...(held && { leaseUntil: Date.now() }),
            status,
            ...(install.targetVersion !== undefined && { targetVersion: install.version }),
            updatedAt: ctx.now,
        },
        STALE,
        install.status,
    );

    return { kept: [], linked, missing, moreDropped: false, outdated: true, status };
};

/** Whether repair may start on this install now. An `installing` install is repairable only after its lease expired. */
export const repairableNow = (install: { leaseUntil?: number; status: string }, now: number): boolean =>
    install.status === "needs-repair" || (install.status === "installing" && (install.leaseUntil === undefined || install.leaseUntil <= now));

/** Refuses a repair of an install that is not repairable now: a live update or install, or one that needs none. */
export const refuseUnrepairable = (install: { leaseUntil?: number; status: string }, pluginSlug: string, now: number): void => {
    if (install.status === "updating") {
        if (install.leaseUntil === undefined || install.leaseUntil > now) {
            throw new LunoraError("CONFLICT", "An update of this plugin is still running");
        }

        return;
    }

    if (!repairableNow(install, now)) {
        throw new LunoraError(
            "CONFLICT",
            install.status === "installing" ? `The plugin "${pluginSlug}" is still being installed` : `The plugin "${pluginSlug}" does not need repair`,
        );
    }
};

/**
 * Dropped children handled per call. Each costs about three global statements (the skill read, its patch, the link delete), and
 * a call that detached anything does nothing else (see `more` below), so five stay far inside the statement budget.
 */
export const DETACH_PER_CALL = 5;

/**
 * An update kept for repair holds the new file's hash, so a `created` link whose key the file no longer has is a child the
 * update meant to drop. It is detached as the update would (marker cleared, a trigger switched off, the child kept), and its
 * link goes. A dropped group chat is detached by nothing in place: its link goes only when its thread is gone or never made, and
 * stays while the thread exists, as update leaves it. At most {@link DETACH_PER_CALL} children are handled; `more` says some remain.
 */
export const detachDropped = async (
    ctx: MutationCtx,
    installId: string,
    userId: string,
    rows: Link[],
    fileKeys: ReadonlySet<string>,
    /** `"leave"` skips a set-aside skill (it is deleted only once the creates are done), `"only"` handles nothing else. */
    setAside: "leave" | "only" = "leave",
): Promise<{ kept: string[]; more: boolean }> => {
    const kept: string[] = [];
    let handled = 0;

    for (const row of rows) {
        if (fileKeys.has(row.entryKey)) {
            continue;
        }

        const marker = markerFor(installId, row.entryKey);

        if (row.kind === "group") {
            const thread = row.state === "created" ? await childIdByMarker(ctx, "group", marker, userId) : undefined;

            if (thread !== undefined) {
                continue;
            }
        }

        const skill =
            row.state === "created" && row.kind === "skill" ? await ctx.db.skills.findFirst({ consistency: "primary", where: { pluginMarker: marker } }) : null;
        const isSetAside = skill !== null && skill.userId === userId && skill.pluginSetAsideAt !== undefined;

        // A set-aside skill waits for the creates: deleting it now loses it when a create then stops on a rate limit.
        if (setAside === "only" ? !isSetAside : isSetAside) {
            continue;
        }

        if (handled >= DETACH_PER_CALL) {
            return { kept, more: true };
        }

        handled += 1;

        if (row.state === "created" && row.kind === "skill") {
            if (skill && skill.userId === userId) {
                // A skill the update set aside is deleted when still sure to go, as the update's own removal would; any other is kept.
                const deleted = skill.pluginSetAsideAt !== undefined && (await dropSetAsideSkill(ctx, skill, row, userId));

                if (deleted) {
                    // Deleting is several statements: it weighs more than a detach against the call's budget.
                    handled += 2;
                } else {
                    if (skill.pluginSetAsideAt === undefined) {
                        await detachSkill(ctx, skill);
                    }

                    kept.push(row.entryKey);
                }
            }
        } else if (row.state === "created" && row.kind === "trigger") {
            const trigger = await ctx.db
                .query("triggers")
                .withIndex("by_plugin_marker", (q) => q.eq("pluginMarker", marker))
                .first();

            if (trigger && trigger.userId === userId) {
                await ctx.db.patch("triggers", trigger._id as Id<"triggers">, { enabled: false, pluginInstallId: "", pluginMarker: "" });

                if (trigger.enabled) {
                    await endUnsent(ctx, trigger, SWITCHED_OFF_DELIVERY);
                }

                kept.push(row.entryKey);

                // The link stays for the next call, which finds the trigger gone and deletes it: the link is a `.global()` row, so its
                // delete would outlive a rollback of this shard's patch.
                continue;
            }
        }

        await ctx.db.delete("pluginItems", row._id as Id<"pluginItems">);
    }

    // A call that detached anything ends there: the link and intent work waits for the next call, so the two never share one
    // call's statement budget.
    return { kept, more: handled > 0 };
};

/**
 * Whether a linked child's live content differs from the hash of its entry in the file repair finishes at. Links are read again: the
 * steps above may have settled a pending hash. A child that is still missing is excluded (it is made from the file, so it will match).
 */
const anyOutdated = async (
    ctx: MutationCtx,
    installId: string,
    entryHashes: ReadonlyMap<string, string> | undefined,
    skip: ReadonlyArray<string>,
): Promise<boolean> => {
    if (entryHashes === undefined) {
        return false;
    }

    const { page } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });
    const skills = await pluginSkillsByKey(ctx, installId);
    const skillKeys: SkillKeyCache = new Map([...skills].map(([entryKey, skill]) => [skill._id as string, entryKey] as const));

    // The child's live content, not the stored link hash: an edit by the person keeps the install partial. A linked child the file no
    // longer has (a dropped group chat whose thread still exists) is outdated too. A group chat keeps the stored hash: its live hash
    // names its participants by entry key, and a deleted skill (made again, then remapped, after this step) would read as an edit.
    for (const row of page) {
        if (row.state !== "created" || skip.includes(row.entryKey)) {
            continue;
        }

        const current = row.kind === "group" ? row.contentHash : await liveHashOf(ctx, installId, row, skillKeys, skills);

        if (entryHashes.get(row.entryKey) !== current) {
            return true;
        }
    }

    return false;
};

/**
 * Links every intent row whose child exists, and returns the install to `installed` once nothing is missing. With the hash of every
 * entry of the file (`entryHashes`), a linked child that still holds other content than the file's makes the finished install
 * `partial` (it is not a complete copy of the file): repair does not rewrite a child, the update does, so a preview of the same file
 * then plans `update` for it.
 */
export const repairRows = async (
    ctx: MutationCtx,
    userId: string,
    pluginSlug: string,
    fileKeys?: ReadonlySet<string>,
    entryHashes?: ReadonlyMap<string, string>,
    /**
     * The generation of a lease the caller already claimed (`beginRepairRows`). The step then skips the repairability check, and the
     * steps that end the repair also release the lease. A step that would leave the install to a takeover writes nothing to the row:
     * the caller settles or keeps the claim.
     */
    held?: number,
): Promise<RepairResult> => {
    // Triggers and group chats live on the owner's shard; anywhere else every child would read as gone and be created again.
    requireOwnerShard(userId, "repair");

    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug, userId } });

    if (!install) {
        throw new LunoraError("NOT_FOUND", `The plugin "${pluginSlug}" is not installed`);
    }

    if (held === undefined) {
        // repo-rule-disable-next-line date-now-in-transaction -- a lease is written and read on the wall clock: a mutation composed from an action inherits the action's start time
        refuseUnrepairable(install, pluginSlug, Date.now());
    } else if (install.generation !== held) {
        throw new LunoraError("CONFLICT", STALE);
    }

    if (install.status === "updating") {
        return await repairStoppedUpdate(ctx, install, held !== undefined);
    }

    const installId = install._id as string;
    const { page: allRows } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });

    // With the file's keys in hand, a link the file no longer has is a dropped child. A plain repair's file holds every key its links
    // came from, so it drops nothing; an update that kept its version is found the same way. The rest of repair sees only the file's keys.
    const dropped = fileKeys === undefined ? { kept: [], more: false } : await detachDropped(ctx, installId, userId, allRows as Link[], fileKeys);
    const { kept } = dropped;

    // More dropped children than one call handles: stop here, within the call's statement budget; the caller calls again.
    if (dropped.more) {
        return { kept, linked: 0, missing: [], moreDropped: true, outdated: false, status: "needs-repair" };
    }

    // A skill an update set aside whose entry the file keeps (or any, for a plain repair) goes back, a few a call.
    const pendingBack = await restoreSetAsideBatch(ctx, installId, fileKeys);

    if (pendingBack.more) {
        return { kept, linked: 0, missing: [], moreDropped: true, outdated: false, status: "needs-repair" };
    }

    const page = fileKeys === undefined ? allRows : allRows.filter((row) => fileKeys.has(row.entryKey));

    let linked = 0;
    const missing: string[] = [];
    const adoptedWebhooks: { entryKey: string; id: string }[] = [];
    // Read after the dropped children were detached, so a detached skill is not seen as a child.
    const skills = await pluginSkillsByKey(ctx, installId);

    // A row marked `created` whose child is gone (a rollback removed it, or the person did) goes back to `intent`.
    for (const row of page) {
        if (row.state !== "created") {
            continue;
        }

        if ((await childIdByMarker(ctx, row.kind, markerFor(installId, row.entryKey), userId, { entryKey: row.entryKey, skills })) !== undefined) {
            continue;
        }

        await patchRow(ctx.db, "pluginItems", row, {
            itemId: undefined,
            pendingHash: undefined,
            replacedItemId: replacedIdOf(row),
            state: "intent",
        });
        missing.push(row.entryKey);
    }

    await resolvePending(ctx, installId, page.filter((row) => !missing.includes(row.entryKey)) as Link[], skills);

    for (const row of page) {
        if (row.state !== "intent") {
            continue;
        }

        const childId = await childIdByMarker(ctx, row.kind, markerFor(installId, row.entryKey), userId, { entryKey: row.entryKey, skills });

        if (childId === undefined) {
            if (!missing.includes(row.entryKey)) {
                missing.push(row.entryKey);
            }

            continue;
        }

        await completeSkillRows(ctx, row, skills);
        await ctx.db.patch("pluginItems", row._id as Id<"pluginItems">, { itemId: childId, state: "created" });
        linked += 1;

        // The create that made this webhook committed but never settled its row, so its one-time secret may not have been shown.
        const trigger = row.kind === "trigger" ? await ctx.db.triggers.findFirst({ consistency: "primary", where: { _id: childId as Id<"triggers"> } }) : null;

        if (trigger?.type === "webhook") {
            adoptedWebhooks.push({ entryKey: row.entryKey, id: childId });
        }
    }

    // With nothing left to create, a skill the update set aside and the file dropped is deleted now. With children still to create it
    // waits for the action to finish them (`settleDroppedSetAside`): a create that stops on a rate limit must not cost the old skill.
    if (fileKeys !== undefined && missing.length === 0) {
        const late = await detachDropped(ctx, installId, userId, allRows as Link[], fileKeys, "only");

        kept.push(...late.kept);

        if (late.more) {
            return { kept, linked, missing: [], moreDropped: true, outdated: false, status: "needs-repair" };
        }
    }

    const outdated = await anyOutdated(ctx, installId, entryHashes, missing);
    const adopted = adoptedWebhooks.length === 0 ? {} : { adoptedWebhooks };

    // A recreated skill's link keeps its old id until the groups were pointed at the new one: finishing now would strand that remap,
    // since an installed row is refused as not needing repair. Read again, as the loop above relinked rows.
    const { page: linkedRows } = missing.length === 0 ? await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } }) : { page: [] };
    const remapOwed = linkedRows.some((row) => row.kind === "skill" && row.state === "created" && !!row.replacedItemId && row.replacedItemId !== row.itemId);

    if (remapOwed) {
        if (install.status === "installing" && held === undefined) {
            await patchInstallIf(
                ctx,
                install._id as Id<"pluginInstalls">,
                install.generation,
                { generation: install.generation + 1, status: "needs-repair", updatedAt: ctx.now },
                STALE,
                install.status,
            );
        }

        return { ...adopted, kept, linked, missing, moreDropped: false, outdated, remapOwed: true, status: "needs-repair" };
    }

    if (missing.length === 0) {
        // An update kept for repair holds its target version; finishing the repair makes it the installed one. The next generation
        // fences out the action that stopped: an installed row carries no lease, so its generation is all that refuses it.
        // One conditional write on the generation and status read at the start, so a concurrent uninstall's claim is never overwritten.
        // The target version is set equal to the version, which reads as none; the lease stays, which an installed row ignores.
        const version = install.targetVersion ?? install.version;

        await patchInstallIf(
            ctx,
            install._id as Id<"pluginInstalls">,
            install.generation,
            {
                generation: install.generation + 1,
                // The missing ones are made and the dropped ones detached; a child still holding other content than the file's keeps the
                // install partial, until the update that rewrites it runs.
                partial: outdated,
                // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
                ...(held !== undefined && { leaseUntil: Date.now() }),
                status: "installed",
                ...(install.targetVersion !== undefined && { targetVersion: version }),
                updatedAt: ctx.now,
                version,
            },
            STALE,
            install.status,
        );

        return { ...adopted, kept, linked, missing, moreDropped: false, outdated, status: "installed" };
    }

    if (install.status === "installing" && held === undefined) {
        await patchInstallIf(
            ctx,
            install._id as Id<"pluginInstalls">,
            install.generation,
            { generation: install.generation + 1, status: "needs-repair", updatedAt: ctx.now },
            STALE,
            install.status,
        );
    }

    return { ...adopted, kept, linked, missing, moreDropped: false, outdated, status: "needs-repair" };
};
