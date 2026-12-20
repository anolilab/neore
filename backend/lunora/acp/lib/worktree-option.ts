/**
 * The project's option to start each new coding-agent thread in its own git worktree (`acp/lib/worktree.ts` is what a start does with it).
 *
 * Two places, never one field shared: a personal project keeps it on its own row (`projects.hostWorktrees`, its owner's), an organization
 * project on each member's own `userSettings.projectWorktrees`, so an organization's admin cannot make a member's computer create folders
 * and no member reads another's. Neither is a key of the runner default (`project-runner.ts`): those entries are evicted at their cap and
 * emptied on a move between spaces, and a choice that decides whether a computer makes folders must be neither lost nor carried.
 * The computer's own switch for the folder still has the last word (`acp_worktree.rs`).
 */
import type { Doc } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

/** The most organization projects one person keeps an option for. Past it a new one is refused, never an old one dropped. */
export const MAX_PROJECT_WORKTREE_OPTIONS = 200;

type ProjectScope = Pick<Doc<"projects">, "hostWorktrees" | "organizationId">;
type MemberOptions = Pick<Doc<"userSettings">, "projectWorktrees"> | null | undefined;

/**
 * Whether a new thread in `project` starts in its own worktree for the caller. An organization project reads only the caller's own entry,
 * and only while it names the organization the project is in now (a project that moved to another space, or out of one, ignores it); a
 * personal project reads only its row. The organization is read with `||`, never `??`: a project moved out of one keeps `""`.
 */
export const worktreeOptionOf = (project: ProjectScope & { _id: string }, settings: MemberOptions): boolean => {
    const organizationId = project.organizationId || undefined;

    if (organizationId !== undefined) {
        return settings?.projectWorktrees?.[project._id] === organizationId;
    }

    return project.hostWorktrees === true;
};

/**
 * Whether new threads in `project` start in their own worktree for `userId`. Their settings are read only when the project is an
 * organization's: this is the one place that decides whose entry is read, so a start, a switch to a computer and the web's query agree.
 */
export const worktreeOptionFor = async (ctx: Pick<QueryCtx, "db">, project: ProjectScope & { _id: string }, userId: string): Promise<boolean> =>
    worktreeOptionOf(project, project.organizationId ? await ctx.db.userSettings.findFirst({ where: { userId } }) : null);
