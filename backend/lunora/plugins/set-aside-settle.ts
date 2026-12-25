/**
 * The batch steps over an install's set-aside skills: restore, or drop when the file no longer has the entry. Kept apart from
 * `set-aside.ts` (which every detach path imports, `lib/account-merge.ts` among them) because they pull in the skills module and the entry hash.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { indexedGroupNames } from "../chat/group/skill-index";
import { THREADS_PER_STEP } from "../chat/group/skill-index-backfill";
import { skillVisibility } from "../skills/access";
import { invalidateSkillsCache } from "../skills/cache";
import { skillRowHash } from "./entry-hash";
import { parseMarker } from "./logic";
import { currentSkill, detachSkill, hasRatings, patchSkillIfCurrent, SET_ASIDE_PER_CALL, slugToRestore } from "./set-aside";

type Context = Pick<MutationCtx, "db">;

/** The threads `groupUsing` reads without a complete index: one index page, since whole thread documents are read. More conversations than this count as a user. */
const GROUP_SCAN_LIMIT = THREADS_PER_STEP;

/**
 * Puts a set-aside skill back. The link's hash follows the slug in the same bracket as the move (pending first), unless the skill was
 * edited meanwhile, in which case the link is left alone and the skill reads as edited, as it would have.
 */
export const restoreSetAsideSkill = async (ctx: Context, snapshot: Doc<"skills">, link: Doc<"pluginItems"> | undefined): Promise<void> => {
    // Read again from the primary, and written conditionally: an owner edit since the caller's read must not be replaced by it.
    const skill = await currentSkill(ctx, snapshot);

    if (skill === null) {
        return;
    }

    const slug = await slugToRestore(ctx, skill);
    const untouched = link !== undefined && link.state === "created" && !link.pendingHash && (await skillRowHash(skill)) === link.contentHash;
    const changes = { pluginSetAsideAt: undefined, pluginSetAsideSlug: undefined, slug };
    const conflict = () => new LunoraError("CONFLICT", "The skill changed while it was restored, so the step runs again");

    if (!untouched) {
        if (!(await patchSkillIfCurrent(ctx, skill, changes))) {
            throw conflict();
        }

        return;
    }

    const restored = await skillRowHash({ ...skill, slug });
    const linkId = link._id as Id<"pluginItems">;

    await ctx.db.patch("pluginItems", linkId, { pendingHash: restored });

    let written: boolean;

    try {
        written = await patchSkillIfCurrent(ctx, skill, changes);
    } catch (error) {
        // A write conflict thrown by the store: nothing was written to the skill, so the link goes back as it was.
        await ctx.db.patch("pluginItems", linkId, { pendingHash: "" });

        throw error;
    }

    if (!written) {
        // Nothing was written to the skill: the link goes back as it was.
        await ctx.db.patch("pluginItems", linkId, { pendingHash: "" });

        throw conflict();
    }

    await ctx.db.patch("pluginItems", linkId, { contentHash: restored, pendingHash: "" });
};

/** A group chat of the owner that names the skill as a participant or synthesizer, if any. Too many conversations to scan counts as a user. */
export const groupUsing = async (ctx: Pick<QueryCtx, "db">, skillId: string, userId: string, scanned?: { threads?: Doc<"threads">[] }): Promise<boolean> => {
    // An owner whose group-chat index is complete is answered from it, however many chats they have; otherwise the bounded scan. A
    // caller checking several skills passes `scanned`, so the scan's chats are read once for all of them.
    const indexed = await indexedGroupNames(ctx, userId, skillId);

    if (indexed !== undefined) {
        return indexed;
    }

    const threads =
        scanned?.threads ??
        (await ctx.db
            .query("threads")
            .withIndex("by_user_and_updatedAt", (q) => q.eq("userId", userId))
            .take(GROUP_SCAN_LIMIT));

    if (scanned) {
        scanned.threads = threads;
    }

    return (
        threads.length >= GROUP_SCAN_LIMIT ||
        threads.some(
            (thread) =>
                thread.groupChat?.synthesizerSkillId === skillId || thread.groupChat?.participants.some((participant) => participant.skillId === skillId),
        )
    );
};

/**
 * A set-aside skill whose entry the file no longer has: deleted when it is still sure to go (unedited, private, named by no group
 * chat), else detached with its old slug back. Returns whether it was deleted. The caller deletes the link.
 */
export const dropSetAsideSkill = async (
    ctx: MutationCtx,
    skill: Doc<"skills">,
    link: Pick<Doc<"pluginItems">, "contentHash" | "pendingHash" | "state"> | undefined,
    userId: string,
): Promise<boolean> => {
    const sure =
        link !== undefined &&
        link.state === "created" &&
        !link.pendingHash &&
        skillVisibility(skill) === "private" &&
        (await skillRowHash(skill)) === link.contentHash &&
        !(await groupUsing(ctx, skill._id as string, userId)) &&
        !(await hasRatings(ctx, skill._id));

    if (sure) {
        // Loaded here: `skills/functions` imports back into the plugin modules, and repair imports this file.
        const { deleteSkillRows } = await import("../skills/functions");

        await deleteSkillRows(ctx, skill._id as Id<"skills">, userId);

        return true;
    }

    await detachSkill(ctx, skill);

    return false;
};

/** Rows of set-aside skills read at a time, and how many reads one call makes at most (the statement budget of the call). */
const SET_ASIDE_PAGE = 25;
const SET_ASIDE_PAGES = 4;

/**
 * Restores up to {@link SET_ASIDE_PER_CALL} of an install's set-aside skills (those whose entry key is in `keys`, or all of them).
 * `more` says the caller should call again. The rows of other entries come first in a read, so it goes on to the next page until it
 * has a batch, the rows are out, or {@link SET_ASIDE_PAGES} reads are spent.
 */
export const restoreSetAsideBatch = async (ctx: MutationCtx, installId: string, keys?: ReadonlySet<string>): Promise<{ more: boolean }> => {
    const mine: Doc<"skills">[] = [];
    let cursor: string | undefined;

    for (let pages = 0; pages < SET_ASIDE_PAGES && mine.length < SET_ASIDE_PER_CALL; pages += 1) {
        const result = await ctx.db.skills.findMany({
            consistency: "primary",
            ...(cursor !== undefined && { cursor }),
            limit: SET_ASIDE_PAGE,
            where: { pluginInstallId: installId, pluginSetAsideAt: { isNull: false } },
        });

        mine.push(
            ...result.page.filter((skill) => {
                const key = parseMarker(skill.pluginMarker ?? "")?.entryKey;

                return key !== undefined && (keys === undefined || keys.has(key));
            }),
        );

        if (result.isDone || !result.continueCursor) {
            break;
        }

        cursor = result.continueCursor;
    }

    if (mine.length === 0) {
        return { more: false };
    }

    const { page: links } = await ctx.db.pluginItems.findMany({ consistency: "primary", where: { installId } });

    for (const skill of mine.slice(0, SET_ASIDE_PER_CALL)) {
        const key = parseMarker(skill.pluginMarker ?? "")?.entryKey;

        await restoreSetAsideSkill(
            ctx,
            skill,
            links.find((row) => row.entryKey === key && row.kind === "skill"),
        );
    }

    await invalidateSkillsCache(ctx, mine[0]?.userId ?? "");

    return { more: mine.length >= SET_ASIDE_PER_CALL };
};
