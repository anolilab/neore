/**
 * Which MCP servers and connected apps the chats of a project use, for the caller (`projects/tool-choice-rules.ts` has the rules,
 * `chat/lib/project-tool-choice.ts` applies them to a run).
 *
 * Kept per person and project on `userSettings.projectToolChoices`, never on the project row: a server's address can hold a token,
 * and each member chooses for themselves, in a shared project too. Absent = every server. Nothing here is read by anyone but the
 * person (and the run that uses their own servers).
 */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { internalQuery } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { systemDb } from "../lib/rls/scope";
import { readableProject, readableProjectGrants } from "./functions";
import { readRunProjectId } from "./run-project";
import { MAX_PROJECT_TOOL_CHOICES, MAX_PROJECT_TOOL_TOTAL_CHARS, normalizeProjectToolKeys, PROJECT_TOOL_CHOICE_FULL } from "./tool-choice-rules";

/** The oldest entries whose projects are looked up when a save would pass the cap: each project row is read whole, so only a few. */
const ENTRIES_CHECKED_AT_CAP = 8;

/**
 * A person's choices with one project's list set, or removed (`null`). Shared by the choices of servers and of skills. A new entry past
 * {@link MAX_PROJECT_TOOL_CHOICES} is refused, never an old one of a live project dropped.
 */
export const withProjectEntry = async (
    ctx: MutationCtx,
    choices: Readonly<Record<string, string[]>> | undefined,
    projectId: string,
    list: string[] | null,
): Promise<Record<string, string[]>> => {
    let kept = Object.entries(choices ?? {}).filter(([key]) => key !== projectId);

    if (list && kept.length >= MAX_PROJECT_TOOL_CHOICES) {
        // At the cap, entries of projects that no longer EXIST make room first. Existence is read past row-level security: the guarded
        // read shows only the caller's own, public and active-organization projects, and a live project of another organization they
        // belong to must not read as gone, or its saved restriction would be dropped.
        const oldest = kept.slice(0, ENTRIES_CHECKED_AT_CAP);
        const ids = oldest.flatMap(([key]) => ctx.db.normalizeId("projects", key) ?? []);
        const { page } = ids.length > 0 ? await systemDb(ctx).projects.findMany({ consistency: "primary", where: { _id: { in: ids } } }) : { page: [] };
        const alive = new Set(page.map((row) => row._id as string));
        const gone = new Set(oldest.filter(([key]) => !alive.has(key)).map(([key]) => key));

        kept = kept.filter(([key]) => !gone.has(key));

        if (kept.length >= MAX_PROJECT_TOOL_CHOICES) {
            throw new LunoraError("BAD_REQUEST", "Too many projects have a choice. Reset it in one first.", { data: { code: PROJECT_TOOL_CHOICE_FULL } });
        }
    }

    return Object.fromEntries(list ? [...kept, [projectId, list]] : kept);
};

/** How many characters a person's choices hold together. */
export const totalChars = (choices: Readonly<Record<string, string[]>>): number =>
    Object.values(choices).reduce((total, list) => total + list.reduce((sum, entry) => sum + entry.length, 0), 0);

/**
 * The caller's choice for a project: the server keys, or `null` for none made (every server). `null` too for a project the caller
 * cannot read. The keys hold the addresses of the servers the caller added, so this answers only the caller's own row.
 */
export const getProjectToolChoice = authQuery
    .input({ projectId: v.id("projects") })
    .output(v.union(v.array(v.string()), v.null()))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (!(await readableProject(ctx, args.projectId, userId))) {
            return null;
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return settings?.projectToolChoices?.[args.projectId] ?? null;
    });

/**
 * Sets the caller's own choice for a project they can read (`null` = every server again, which removes the entry). It only ever
 * narrows what a run offers. Refused while impersonating: a choice decides what the person's own servers may be used for.
 */
export const setProjectToolChoice = authMutation
    .use(rateLimit("projects/update"))
    // The keys carry the servers' addresses, so they stay out of the request log.
    .input({ projectId: v.id("projects"), serverKeys: v.sensitive(v.union(v.array(v.string().max(MAX_LENGTH.url * 9 + 16)), v.null())) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Not available while acting as another person.");
        }

        // Resetting one's own entry needs no access to the project, so an entry for one the person can no longer read can still go.
        // Setting a list needs it: from the primary, so a membership revoked a moment ago does not admit the write.
        if (args.serverKeys !== null && !(await readableProject(ctx, args.projectId, userId, { primary: true }))) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const normalized = args.serverKeys === null ? null : normalizeProjectToolKeys(args.serverKeys);

        if (normalized && "error" in normalized) {
            throw new LunoraError("BAD_REQUEST", normalized.error);
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
        const projectToolChoices = await withProjectEntry(ctx, settings?.projectToolChoices, args.projectId, normalized && normalized.keys);

        if (totalChars(projectToolChoices) > MAX_PROJECT_TOOL_TOTAL_CHARS) {
            throw new LunoraError("BAD_REQUEST", "Too many servers are named across projects. Reset the choice in one first.", {
                data: { code: PROJECT_TOOL_CHOICE_FULL },
            });
        }

        // Nothing stored and nothing to store: no settings row is made for a choice that is already absent.
        if (settings !== null || normalized) {
            await saveUserSettings(ctx.db, settings, userId, { projectToolChoices }, ctx.user.activeOrganization?.id ?? null);
        }

        // Counts only: a key holds a server's address.
        ctx.log.event("projects.set_tool_choice", { count: normalized?.keys.length ?? null });

        return null;
    });

/**
 * The project a run's chat belongs to (`readRunProjectId`). Internal: `chat/lib/project-tool-choice.ts`. Throws for a chat it cannot
 * read, which the run reads as "unknown" and answers with no external server.
 */
export const getRunProjectId = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { threadId }, ctx }) => await readRunProjectId(ctx, threadId));

/**
 * A person's own choice for a project: the server keys, `null` = none made. Internal: `chat/lib/project-tool-choice.ts`, for the
 * person whose servers the run loads. A failed read throws, never reads as "no choice".
 *
 * `mustExist`: the project is one the SERVER named for the run (a task's own), not one a chat is filed in. Deleting a project erases
 * the owner's choice, so for such a run an absent choice cannot tell "never made" from "erased with the project": a project that is
 * gone, or whose id cannot be resolved, answers `[]` (no external server). Existence is read on the primary and past row-level
 * security, and is NOT readability: a live project the person cannot read keeps its saved choice applied.
 */
export const getProjectToolKeys = internalQuery
    .input({ mustExist: v.optional(v.boolean()), projectId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.array(v.string()), v.null()))
    .query(async ({ args: { mustExist, projectId, userId }, ctx }) => {
        if (mustExist === true) {
            const id = ctx.db.normalizeId("projects", projectId);
            const row = id ? await systemDb(ctx).projects.findFirst({ consistency: "primary", where: { _id: id } }) : null;

            if (!row) {
                return [];
            }
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return settings?.projectToolChoices?.[projectId] ?? null;
    });

/**
 * The name and address of every server a person saved, enabled or not: no header, no secret. Internal: the MCP app proxy, which
 * names the server an app call means and tells whether its address is shared. Unlike `getMCPServersQuery` a failed read THROWS,
 * so a left-out server is refused rather than read as one the person never had.
 */
export const getSavedServerList = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(v.object({ name: v.string(), url: v.string() })))
    .query(async ({ args: { userId }, ctx }) => {
        const preferences = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        return (preferences?.mcpServers ?? []).map((server) => {
            return { name: server.name, url: server.url };
        });
    });

/** The entries of a person's choices whose projects are looked up in one read by {@link hasProjectToolChoice}: each project row is read whole. */
const ENTRIES_PER_LOOKUP = 16;

/**
 * Whether a person keeps a choice for a project they can still read. Internal: the MCP app proxy, which refuses a call that names no
 * chat for such a person, since without the chat it cannot tell which project's choice holds. An entry for a project that is gone, or
 * that the person left, blocks nothing. The entries are looked up a few at a time (each project row is read whole), until one is
 * readable: every entry is judged, so stale entries never read as a live choice. At most 200 entries, so a bounded number of reads.
 * A failed read throws.
 */
export const hasProjectToolChoice = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .query(async ({ args: { userId }, ctx }) => {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
        const entries = Object.keys(settings?.projectToolChoices ?? {});

        for (let start = 0; start < entries.length; start += ENTRIES_PER_LOOKUP) {
            const ids = entries.slice(start, start + ENTRIES_PER_LOOKUP).flatMap((key) => ctx.db.normalizeId("projects", key) ?? []);
            // The rule of `readableProject`, for many ids in a few reads, from the primary: a membership revoked a moment ago leaves an entry nothing can read.
            const readable = await readableProjectGrants(ctx, ids, userId, { primary: true });

            if (readable.size > 0) {
                return true;
            }
        }

        return false;
    });
