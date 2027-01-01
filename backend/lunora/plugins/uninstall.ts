/**
 * Uninstall: removes a plugin's children and its install, in three steps.
 *
 *   1. `uninstallRows` (begin): refuses first, then takes the lease and sweeps. A group chat with messages refuses the whole
 *      uninstall, and so does a group chat of someone else that uses a skill of this plugin. An unedited skill is deleted with
 *      its rows. An edited skill is kept with its marker cleared. Triggers are switched off here and judged in the finish step.
 *      The plugin's own empty group chats are returned for deletion.
 *   2. The action deletes those empty group chats, in pages (`deleteAllForThreadIdAsync`, which is only callable from an action).
 *   3. `finishUninstallRows` deletes the held-back skills, then the plugin's triggers a few a call (an unedited one goes with its
 *      runs and webhook route; an edited one is kept, detached and off), then the links, a page a call, and last the slot and the
 *      install. The links go after the triggers because the edited check reads their hashes.
 *
 * Cleared fields are "" rather than absent: the schema cannot clear an optional field with a patch.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { DEFAULT_GROUP_TITLE } from "../chat/group/functions";
import { THREADS_PER_STEP } from "../chat/group/skill-index-backfill";
import { indexedGroupUsers } from "../chat/group/skill-index";
import { skillVisibility } from "../skills/access";
import { releaseInstallSlot } from "./install-slots";
import { refuseWhileMerging, releaseWhileMerging, requireOwnerShard } from "./owner-shard";
import { skillRowHash, triggerRowHash } from "./entry-hash";
import { leaseLapsed, patchInstallIf, STALE } from "./held-install";
import { LEASE_MS, parseMarker } from "./logic";
import { threadOwnerCustomized } from "../chat/group/shared";
import { deleteSkillRows } from "../skills/functions";
import { endUnsent, SWITCHED_OFF_DELIVERY } from "../triggers/computer";
import { deleteTriggerRows } from "../triggers/functions";
import { detachSkill, hasRatings } from "./set-aside";

/** The `data.code` of a refusal that names the group chat in the way: `data.threadId` is its thread id, `data.reason` is `"has-messages"` or `"uses-skill"`. */
export const UNINSTALL_BLOCKED_CODE = "PLUGIN_UNINSTALL_BLOCKED";

const blockedBy = (message: string, threadId: string, reason: "has-messages" | "uses-skill"): LunoraError =>
    new LunoraError("CONFLICT", message, { data: { code: UNINSTALL_BLOCKED_CODE, reason, threadId } });

/** How many of the plugin's own group chats a scan reads. A scan that reaches it cannot prove them all removable, so it refuses. */
const GROUP_SCAN_LIMIT = 300;

/**
 * Threads the fallback for an incomplete group-chat index reads: one index page. Whole thread documents are read (a custom prompt can be
 * 2 MB), so 300 of them could pass the shard's 32 MiB read limit; a scan that fills this keeps the skills instead of deleting them.
 */
const FALLBACK_SCAN_LIMIT = THREADS_PER_STEP;

/** A page of rows, as `findMany` returns it. */
interface RowPage<T> {
    continueCursor?: string | null;
    isDone: boolean;
    page: T[];
}

/** Every row a `findMany` matches, page by page: one read stops at a page, and a missed row would be misjudged. */
const readAllPages = async <T>(read: (cursor: string | null) => Promise<RowPage<T>>): Promise<T[]> => {
    const rows: T[] = [];
    let cursor: string | null = null;

    for (;;) {
        const result: RowPage<T> = await read(cursor);

        rows.push(...result.page);

        if (result.isDone || !result.continueCursor) {
            return rows;
        }

        cursor = result.continueCursor;
    }
};

export interface UninstallBegun {
    generation: number;
    groups: string[];
    installId: string;
    kept: string[];
    /** Ids of unedited private skills that one of the plugin's own groups names. They go in the finish step, if no kept group needs them. */
    pendingSkills: string[];
    removed: number;
}

export const uninstallRows = async (ctx: MutationCtx, userId: string, pluginSlug: string): Promise<UninstallBegun> => {
    // The group chats, messages and skills scanned below live on the owner's shard. On another shard the scans would find
    // nothing, and the sweep would remove the global rows without the checks.
    requireOwnerShard(userId, "uninstall");
    await refuseWhileMerging(ctx, userId);

    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { pluginSlug, userId } });

    if (!install) {
        throw new LunoraError("NOT_FOUND", `The plugin "${pluginSlug}" is not installed`);
    }

    if (["installing", "uninstalling", "updating"].includes(install.status) && install.leaseUntil !== undefined && install.leaseUntil > ctx.now) {
        throw new LunoraError("CONFLICT", `The plugin "${pluginSlug}" is busy. Try again in a few minutes.`);
    }

    const installId = install._id as string;
    const links = await readAllPages(async (cursor) => await ctx.db.pluginItems.findMany({ consistency: "primary", cursor, where: { installId } }));
    const skills = await readAllPages(
        async (cursor) => await ctx.db.skills.findMany({ consistency: "primary", cursor, where: { pluginInstallId: installId } }),
    );
    const skillIds = new Set(skills.map((skill) => skill._id as string));

    // The plugin's own group chats: any with messages refuses the uninstall; the empty ones go with it.
    const ownGroups = await ctx.db
        .query("threads")
        .withIndex("by_plugin_install", (q) => q.eq("pluginInstallId", installId))
        .take(GROUP_SCAN_LIMIT);

    if (ownGroups.length >= GROUP_SCAN_LIMIT) {
        throw new LunoraError("CONFLICT", "This plugin has too many group chats to remove in one step. Delete some of them first.");
    }

    const groups: string[] = [];

    for (const group of ownGroups) {
        const message = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", group._id as Id<"threads">))
            .first();

        // A retry (the install is already `uninstalling`) keeps a group that gained a message since the first step: the delete step
        // detaches it, as it does a group that got one between the steps of a first run.
        if (message && install.status !== "uninstalling") {
            throw blockedBy(
                `"${group.title ?? "A group chat"}" has messages. Delete it yourself first, then uninstall the plugin.`,
                group._id as string,
                "has-messages",
            );
        }

        groups.push(group._id as string);
    }

    let scanFull = false;
    // A retry keeps a skill another chat took up since the first step: the finish step keeps and detaches it, so only a first call refuses.
    const retry = install.status === "uninstalling";

    // A returning owner's index may be unfinished: the action walks a few pages before this call (`advanceIndex`), so this one schedules nothing.
    const indexedUsers = skillIds.size > 0 ? await indexedGroupUsers(ctx, userId, [...skillIds], installId, new Set(groups)) : undefined;

    if (indexedUsers) {
        // The owner's group-chat index is complete: no scan, so no page to fill. A skill it cannot vouch for is kept, as a full scan keeps it.
        scanFull = indexedUsers.unknown;

        const [user] = indexedUsers.users;

        if (user && !retry) {
            throw blockedBy(`"${user.title ?? "A group chat"}" uses a skill of this plugin. Change that group chat first.`, user._id as string, "uses-skill");
        }
    } else if (skillIds.size > 0) {
        const threads = await ctx.db
            .query("threads")
            .withIndex("by_user_and_updatedAt", (q) => q.eq("userId", userId))
            .take(FALLBACK_SCAN_LIMIT);

        // A scan that fills its page cannot prove no group chat uses a skill: the skills are kept and detached below, not deleted.
        scanFull = threads.length >= FALLBACK_SCAN_LIMIT;

        // The plugin's own groups use its skills by design; only someone else's group blocks.
        const user = threads.find(
            (thread) => thread.pluginInstallId !== installId && thread.groupChat?.participants.some((participant) => skillIds.has(participant.skillId)),
        );

        if (user && !retry) {
            throw blockedBy(`"${user.title ?? "A group chat"}" uses a skill of this plugin. Change that group chat first.`, user._id as string, "uses-skill");
        }
    }

    const generation = install.generation + 1;

    // The claim is conditional on the generation and status read above: a repair that claimed the same install in between wins, and
    // this one is refused, so two actions never both believe they own it.
    await patchInstallIf(
        ctx,
        install._id as Id<"pluginInstalls">,
        install.generation,
        // repo-rule-disable-next-line date-now-in-transaction -- a lease is written and read on the wall clock: a mutation composed from an action inherits the action's start time
        { generation, leaseUntil: Date.now() + LEASE_MS, status: "uninstalling", updatedAt: ctx.now },
        STALE,
        install.status,
    );

    await releaseWhileMerging(ctx, userId, async () => {
        await ctx.db.patchIf("pluginInstalls", install._id as Id<"pluginInstalls">, {
            // repo-rule-disable-next-line date-now-in-transaction -- releases the lease as of now, on the clock the lease is read against
            patch: { leaseUntil: Date.now(), status: install.status, updatedAt: ctx.now },
            where: { generation },
        });
    });

    const kept: string[] = [];
    const pendingSkills: string[] = [];

    for (const skill of skills) {
        const marker = parseMarker(skill.pluginMarker ?? "");
        const link = links.find((row) => row.entryKey === marker?.entryKey);
        // A skill shared beyond its owner may sit in another person's group chat, on a shard this step cannot scan: keep it.
        const edited = scanFull || !link || skillVisibility(skill) !== "private" || (await skillRowHash(skill)) !== link.contentHash;

        if (edited) {
            await detachSkill(ctx, skill);
            kept.push(skill.name);
            continue;
        }

        // Deleting a skill is several D1 statements (stats, ratings, files, the row), so none is deleted here, after the claim: the
        // finish step deletes pending skills a few a call.
        pendingSkills.push(skill._id as string);
    }

    const triggers = await ctx.db
        .query("triggers")
        .withIndex("by_plugin_install", (q) => q.eq("pluginInstallId", installId))
        .collect();

    // Switched off now, so none runs while the uninstall goes on. Deleting one reads and deletes its runs and its webhook route,
    // so none is deleted here: the finish step judges each (edited or not) and deletes a few a call.
    for (const trigger of triggers) {
        if (!trigger.enabled) {
            continue;
        }

        await ctx.db.patch("triggers", trigger._id as Id<"triggers">, { enabled: false });
        await endUnsent(ctx, trigger, SWITCHED_OFF_DELIVERY);
    }

    return { generation, groups, installId, kept, pendingSkills, removed: 0 };
};

/**
 * Keeps a group chat of the plugin: detaches it, and detaches the plugin's skills it names in the same transaction. Written in one
 * step so that an action that stops right after still leaves a state a retry can finish: a detached group that named skills still
 * owned by the plugin would otherwise read as someone else's group using them, and the retry would refuse for good.
 */
export const detachKeptGroup = async (ctx: MutationCtx, threadId: string, installId: string): Promise<void> => {
    const group = await ctx.db.get("threads", threadId as Id<"threads">);

    const participants = group?.groupChat?.participants ?? [];

    for (const participant of participants) {
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: participant.skillId as Id<"skills"> } });

        if (skill?.pluginInstallId === installId) {
            await detachSkill(ctx, skill);
        }
    }

    await ctx.db.patch("threads", threadId as Id<"threads">, { pluginInstallId: "", pluginMarker: "" });
};

/**
 * Run right before a group chat is deleted. The begin step checked it was empty, but that check and the delete are separate
 * transactions, so a message may have landed in between. Throwing here would strand a half-uninstalled plugin (skills swept,
 * lease held, begin refuses retries), so a group that now has messages is detached and kept instead.
 *
 * Returns `true` when the group may be deleted, `false` when it was kept.
 */
export const claimGroupForDelete = async (ctx: MutationCtx, installId: string, generation: number, threadId: string): Promise<boolean> => {
    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: installId as Id<"pluginInstalls"> } });

    if (!install || install.generation !== generation || leaseLapsed(install)) {
        throw new LunoraError("CONFLICT", "STALE_LEASE: this uninstall was taken over by another action");
    }

    const thread = await ctx.db.get("threads", threadId as Id<"threads">);

    if (!thread || thread.pluginInstallId !== installId) {
        return false;
    }

    const message = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId as Id<"threads">))
        .first();

    // A pin keeps a group as a message does: its deletion needs a second page, and a stopped action could not find it again.
    const pin = message
        ? undefined
        : await ctx.db
              .query("threadPins")
              .withIndex("by_thread", (q) => q.eq("threadId", threadId as Id<"threads">))
              .first();

    // The owner's custom prompt, publishing or private share is theirs to lose: uninstall has no file to compare, so those keep the chat.
    if (message || pin || (await threadOwnerCustomized(ctx, threadId as Id<"threads">, thread))) {
        await detachKeptGroup(ctx, threadId, installId);

        return false;
    }

    return true;
};

export interface UninstallFinished {
    /** True while links are left: the caller calls again (with no pending skills or kept groups) until it is false. */
    hasMore: boolean;
    kept: string[];
    removed: number;
}

/**
 * Skills one finish call deletes. A delete reads the skill's stats, ratings and files and deletes them and the row (about eight D1
 * statements). It is one: the global skill row commits even when a later step of the mutation throws, and the shard's revision
 * deletes and purge job do not, so a second skill's failure would strand the first one's revisions.
 */
export const SKILLS_PER_CALL = 1;

/**
 * Triggers one finish call handles. A delete reads one batch of the trigger's runs (each can hold a webhook payload of about 1 MiB)
 * and its claims and deletes its webhook route (a D1 statement), so one trigger a call keeps the read under the shard's 32 MiB.
 */
export const TRIGGERS_PER_CALL = 1;

/** Links one finish call deletes: each is a read and a delete against the invocation's D1 queries. */
const LINKS_PER_CALL = 10;

/**
 * Handles up to `TRIGGERS_PER_CALL` triggers still attached to the install. An unedited one is deleted with its webhook route
 * and one batch of its runs (`deleteTriggerRows` schedules the rest); an edited one (or one without a link) is kept, detached
 * and off, and reported. Returns true when it handled any.
 */
const finishTriggers = async (ctx: MutationCtx, installId: string, userId: string, result: Omit<UninstallFinished, "hasMore">): Promise<boolean> => {
    const triggers = await ctx.db
        .query("triggers")
        .withIndex("by_plugin_install", (q) => q.eq("pluginInstallId", installId))
        .take(TRIGGERS_PER_CALL + 1);

    if (triggers.length === 0) {
        return false;
    }

    const links = await readAllPages(async (cursor) => await ctx.db.pluginItems.findMany({ consistency: "primary", cursor, where: { installId } }));

    for (const trigger of triggers.slice(0, TRIGGERS_PER_CALL)) {
        const triggerId = trigger._id as Id<"triggers">;
        const link = links.find((row) => row.entryKey === parseMarker(trigger.pluginMarker ?? "")?.entryKey);

        if (trigger.userId !== userId || !link || (await triggerRowHash(trigger)) !== link.contentHash) {
            await ctx.db.patch("triggers", triggerId, { enabled: false, pluginInstallId: "", pluginMarker: "" });

            // On again since the uninstall began.
            if (trigger.enabled) {
                await endUnsent(ctx, trigger, SWITCHED_OFF_DELIVERY);
            }

            result.kept.push(trigger.name);
            continue;
        }

        await deleteTriggerRows(ctx, triggerId);
        result.removed += 1;
    }

    // True after any trigger was handled: the links wait for a call of their own, past the triggers' shard deletes.
    return true;
};

/**
 * The last step: the held-back skills, the links and the install go. Called once the group chats have been deleted. A pending
 * skill that a kept group chat still names is detached instead of deleted, the way an edited skill is.
 */
export const finishUninstallRows = async (
    ctx: MutationCtx,
    installId: string,
    generation: number,
    options: { keptGroups?: string[]; pendingSkills?: string[]; settled?: boolean } = {},
): Promise<UninstallFinished> => {
    const install = await ctx.db.pluginInstalls.findFirst({ consistency: "primary", where: { _id: installId as Id<"pluginInstalls"> } });

    if (!install || install.generation !== generation || install.status !== "uninstalling" || leaseLapsed(install)) {
        throw new LunoraError("CONFLICT", "STALE_LEASE: this uninstall was taken over by another action");
    }

    requireOwnerShard(install.userId, "uninstall");

    const result: Omit<UninstallFinished, "hasMore"> = { kept: [], removed: 0 };
    const usedByKept = new Set<string>();

    const keptGroups = options.keptGroups ?? [];
    const allPending = options.pendingSkills ?? [];
    const pendingSkills = allPending.slice(0, SKILLS_PER_CALL);

    // The kept chats are read for their title (the first call reports them) and for the skills they name (the recheck of the skills
    // deleted in this call). A later call with no skill left to delete needs neither, so it reads none of them.
    if (options.settled !== true || pendingSkills.length > 0) {
        for (const threadId of keptGroups) {
            const group = await ctx.db.get("threads", threadId as Id<"threads">);

            // A kept group chat is reported by its title, never by its id, and once: the calls that follow the first are `settled`.
            if (group && options.settled !== true) {
                result.kept.push(group.title?.trim() || DEFAULT_GROUP_TITLE);
            }

            const participants = group?.groupChat?.participants ?? [];

            for (const participant of participants) {
                usedByKept.add(participant.skillId);
            }
        }
    }

    const planned =
        pendingSkills.length > 0
            ? await readAllPages(async (cursor) => await ctx.db.pluginItems.findMany({ consistency: "primary", cursor, where: { installId } }))
            : [];

    // The owner's group chats, read once for the call: one may have gained a pending skill since begin. A scan that fills its page
    // cannot prove none does, so every skill is kept then, as at begin.
    let usedByOthers = new Set<string>();
    let scanFull = false;

    const ownGroups =
        pendingSkills.length > 0
            ? await ctx.db
                  .query("threads")
                  .withIndex("by_plugin_install", (q) => q.eq("pluginInstallId", installId))
                  .take(GROUP_SCAN_LIMIT)
            : [];
    const indexedUsers =
        pendingSkills.length > 0
            ? await indexedGroupUsers(ctx, install.userId, pendingSkills, installId, new Set(ownGroups.map((group) => group._id as string)))
            : undefined;

    if (indexedUsers) {
        scanFull = indexedUsers.unknown;
        usedByOthers = new Set(indexedUsers.users.flatMap((thread) => thread.groupChat?.participants.map((participant) => participant.skillId) ?? []));
    } else if (pendingSkills.length > 0) {
        const threads = await ctx.db
            .query("threads")
            .withIndex("by_user_and_updatedAt", (q) => q.eq("userId", install.userId))
            .take(FALLBACK_SCAN_LIMIT);

        scanFull = threads.length >= FALLBACK_SCAN_LIMIT;
        usedByOthers = new Set(
            threads.flatMap((thread) =>
                thread.pluginInstallId === installId ? [] : (thread.groupChat?.participants.map((participant) => participant.skillId) ?? []),
            ),
        );
    }

    for (const skillId of pendingSkills) {
        const skill = await ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skillId as Id<"skills"> } });

        if (!skill) {
            continue;
        }

        // Detached already, by the kept group that names it (`detachKeptGroup`) or by a repair that dropped it meanwhile: it stays,
        // so it is reported as kept.
        if (skill.pluginInstallId !== installId) {
            result.kept.push(skill.name);
            continue;
        }

        // Judged again as at begin: the owner may have edited or shared the skill while the groups were being deleted.
        const link = planned.find((row) => row.entryKey === parseMarker(skill.pluginMarker ?? "")?.entryKey);
        const changed = !link || skillVisibility(skill) !== "private" || (await skillRowHash(skill)) !== link.contentHash;

        if (usedByKept.has(skillId) || usedByOthers.has(skillId) || scanFull || changed || (await hasRatings(ctx, skill._id))) {
            await detachSkill(ctx, skill);
            result.kept.push(skill.name);
            continue;
        }

        // None reads its history here, the job removes it.
        await deleteSkillRows(ctx, skill._id as Id<"skills">, install.userId, { deferHistory: true });
        result.removed += 1;
    }

    // Skills first, a few a call; the links and the install wait for a call of their own, so no call adds link deletes on top of
    // skill deletes and passes the statement limit.
    if (allPending.length > 0) {
        return { ...result, hasMore: true };
    }

    // Then the triggers, a few a call, while their links still hold the hashes that tell an edited one from an unedited one.
    if (await finishTriggers(ctx, installId, install.userId, result)) {
        return { ...result, hasMore: true };
    }

    // Links go in calls of their own, with no shard delete beside them: a link delete is not rolled back with the shard
    // transaction, and a link gone while a trigger delete rolls back makes the retry read that trigger as edited.
    const { page: links } = await ctx.db.pluginItems.findMany({ consistency: "primary", limit: LINKS_PER_CALL, where: { installId } });

    if (links.length > 0) {
        for (const link of links) {
            await ctx.db.delete("pluginItems", link._id as Id<"pluginItems">);
        }

        return { ...result, hasMore: true };
    }

    // The slot and the install go last, once no link is left: a failed link delete leaves the install for a retry by slug.
    await releaseInstallSlot(ctx, installId);
    await ctx.db.delete("pluginInstalls", install._id as Id<"pluginInstalls">);

    return { ...result, hasMore: false };
};
