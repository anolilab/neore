/**
 * The team notes a run is given, from an action: the access check and revision, the rows (cached per revision and reader), and the
 * choice of what fits (`select.ts`). A failed read gives none: the run goes on without them.
 *
 * The cached copy is the rows' text as one reader sees it, with no author id. It is found only through the revision the state row
 * holds now, so a change, a level or the switch leaves it unreachable, and an erased project's entries are dropped by name.
 */
import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { cacheKeyFor } from "../lib/action-cache";
import { logger } from "../lib/logger";
import { TEAM_NOTES_CACHE_TTL_MS, teamNotesCacheName } from "./cache";
import { type TeamNoteEntry, teamNoteLine, teamNoteLinesOf, teamNotesBlock } from "./frame";
import { selectTeamNotes, TEAM_NOTES_ROOM } from "./select";

const noteLogger = logger.scope("project-notes");

export interface RunTeamNotes {
    /** The block for the system prompt; `undefined` when the run is given no note. */
    block?: string;
    /** How many notes the block holds. */
    count: number;
}

export const NO_TEAM_NOTES: RunTeamNotes = { count: 0 };

export interface TeamNotesRun {
    /** The run also reads personal memory, so the team notes take at most their reserved places. */
    besideMemory: boolean;
    projectId: string;
    searchText: string;
    /** Who started the turn, when that is not `userId`. */
    startedBy?: string;
    userId: string;
}

type ReadContext = Pick<ActionCtx, "runMutation" | "runQuery">;

const keyOf = async (ctx: Pick<ActionCtx, "runQuery">, run: Pick<TeamNotesRun, "projectId" | "startedBy" | "userId">) =>
    await ctx.runQuery(internal.project_notes.run.getTeamNotesKeyForRun, {
        projectId: run.projectId as Id<"projects">,
        ...(run.startedBy !== undefined && { startedBy: run.startedBy }),
        userId: run.userId,
    });

type RunKey = { organizationId: string; ownerId: string; readerId: string; revision: number };

/** The rows as they are now, past the cache. */
const listEntries = async (ctx: Pick<ActionCtx, "runQuery">, projectId: string, key: RunKey): Promise<TeamNoteEntry[]> =>
    await ctx.runQuery(internal.project_notes.run.listTeamNotesForRun, {
        organizationId: key.organizationId,
        ownerId: key.ownerId,
        projectId: projectId as Id<"projects">,
        readerId: key.readerId,
    });

const readEntries = async (ctx: ReadContext, projectId: string, key: RunKey): Promise<TeamNoteEntry[]> => {
    const name = teamNotesCacheName(projectId);
    const cacheKey = await cacheKeyFor(name, JSON.stringify([key.revision, key.readerId, key.organizationId, key.ownerId]));
    const cached = await ctx.runQuery(internal.lib.action_cache.get, { key: cacheKey, now: Date.now() });

    if (cached.kind === "hit") {
        return cached.value as TeamNoteEntry[];
    }

    const entries = await listEntries(ctx, projectId, key);

    try {
        await ctx.runMutation(internal.lib.action_cache.put, { key: cacheKey, name, ttl: TEAM_NOTES_CACHE_TTL_MS, value: entries });
    } catch (error) {
        noteLogger.warn("The team notes could not be cached", { error });
    }

    return entries;
};

export const loadTeamNotes = async (ctx: ReadContext, run: TeamNotesRun): Promise<RunTeamNotes> => {
    try {
        const key = await keyOf(ctx, run);

        if (key === null) {
            return NO_TEAM_NOTES;
        }

        const entries = await readEntries(ctx, run.projectId, key);
        const lines = selectTeamNotes(entries, run.searchText, run.besideMemory ? TEAM_NOTES_ROOM.besideMemory : TEAM_NOTES_ROOM.alone);
        const block = teamNotesBlock(lines);

        return block === undefined ? NO_TEAM_NOTES : { block, count: lines.length };
    } catch (error) {
        noteLogger.warn("The team notes could not be read; the run goes on without them", { error });

        return NO_TEAM_NOTES;
    }
};

/**
 * Whether the block in a saved prompt may be sent again: the people the turn is for may still read the notes, and every entry it
 * holds reads today as it did then. Checked against the rows themselves, not the revision, which a write racing another can leave
 * unmoved. A failed read says no.
 */
export const teamNotesStillCurrent = async (
    ctx: Pick<ActionCtx, "runQuery">,
    run: { projectId: string; prompt: string; startedBy?: string; userId: string },
): Promise<boolean> => {
    try {
        const key = await keyOf(ctx, run);

        if (key === null) {
            return false;
        }

        const entries = await listEntries(ctx, run.projectId, key);
        const current = new Set(entries.map((entry) => teamNoteLine(entry)));

        return teamNoteLinesOf(run.prompt).every((line) => current.has(line));
    } catch (error) {
        noteLogger.warn("The team notes could not be checked; the run goes on without them", { error });

        return false;
    }
};
