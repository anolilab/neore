import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isRetireCapable, isStartBranchCapable, isWorktreeCapable, isWorktreeOnlyCapable } from "../../devices/lib/state";
import { sha256Hex } from "../../lib/crypto";
import { projectStartBranches, readableProject } from "../../projects/functions";
import { LunoraError } from "lunorash/server";
import type { HandoffStart } from "./handoff-work";
import { pendingHandoffStart, worktreeBeforeHandoff } from "./handoff-work";
import { sessionOfThread } from "./sessions";

type Session = Doc<"acpSessions">;

/** The longest branch name the backend keeps for a session; the computer's own limit (`acp_worktree.rs`) is the same. */
export const WORKTREE_BRANCH_MAX = 100;

/**
 * A thread's worktree id: eight lower-case hex digits of its id's hash. It names a folder and a branch on the computer, so it is
 * made here from the thread and never taken from a client; the computer refuses any other shape.
 */
export const worktreeIdOf = async (threadId: Id<"threads">): Promise<string> => {
    const digest = await sha256Hex(String(threadId));

    return digest.slice(0, 8);
};

/** The space alone, not `\s`: git and the computer take the other ones Unicode has. */
const BRANCH_FORBIDDEN = /[\p{Cc} ~^:?*[\\]/u;
const BRANCH_EDGE_START = /^[-/.]/u;
const BRANCH_EDGE_END = /[/.]$/u;

/** A branch name git takes and the computer accepts: `git check-ref-format` without git, as `valid_branch` in `acp_worktree.rs` reads it. */
export const isWorktreeBranch = (branch: string): boolean =>
    branch.length > 0 &&
    new TextEncoder().encode(branch).length <= WORKTREE_BRANCH_MAX &&
    !BRANCH_EDGE_START.test(branch) &&
    !BRANCH_EDGE_END.test(branch) &&
    !branch.endsWith(".lock") &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !branch.includes("@{") &&
    branch !== "@" &&
    !BRANCH_FORBIDDEN.test(branch) &&
    branch.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));

/** What a person is told when a thread asks for a worktree on a computer that cannot make one, and nothing was started. */
export const WORKTREE_UNAVAILABLE_NOTICE =
    "That computer cannot run this thread in its own worktree. Update the Neore app on it, or start the thread from a computer that can.";

/** The phrase kept when a start fails for a reason this list does not name. */
export const WORKTREE_OTHER_REASON = "the worktree could not be made";
/** The phrase kept when the session opened in the shared folder itself, not in a worktree (the folder is not a repository, or has no commit). */
export const WORKTREE_NOT_USED_REASON = "this thread works in the folder itself, not in a worktree";

/**
 * The only reasons a session's worktree shows when it failed: fixed phrases, never a path or git's own line. They come from three places, each
 * pinned to the text that makes it by a test: the computer's refusals of a start (`acp_worktree.rs`), the desktop's own (`WORKTREE_PHRASES` in
 * `apps/desktop/src/acp/worktree.ts`) and the backend's two above. A phrase that is not here is stored as {@link WORKTREE_OTHER_REASON}.
 */
export const WORKTREE_REASONS: ReadonlySet<string> = new Set([
    "a second folder of this worktree, ending in .undo, is beside it and holds work",
    "a start's worktree is not valid",
    "a worktree folder with this name already exists",
    "git could not make or read the worktree",
    "git could not remove the worktree",
    "git did not finish in time",
    "git is not installed on this computer",
    "no free branch name was left for this worktree",
    "that folder is not a git repository with a commit",
    "that folder is not a worktree of this repository",
    "that folder is not the repository the work was saved from",
    "that folder is not the top of a plain git repository",
    "that worktree belongs to another thread",
    "the branch prefix is not one this app can use",
    "the folder for worktrees could not be made",
    "the folder for worktrees is not one this app made",
    "the folder next to the repository is not writable",
    "the handoff branch is not on the remote",
    "the handoff branch no longer holds the work that was saved",
    "there is not enough free disk space for another worktree",
    "the repository has no remote to fetch the saved work from",
    "the saved work could not be fetched from the remote",
    "the shared folder is not available on this computer",
    "the size of the repository could not be read",
    "the worktree's path would be too long",
    "the worktree id is not one this app makes",
    "the worktree step was cancelled",
    "this folder already has as many worktrees as this app keeps",
    "this repository's own git settings are not ones this app will run git under",
    "this thread's branch is checked out in another folder",
    "too many worktrees; remove one first",
    WORKTREE_NOT_USED_REASON,
    WORKTREE_OTHER_REASON,
    "worktrees are not available on a server",
    "worktrees are off for that folder",
]);

/**
 * The phrase to keep for text a computer sent (a refusal's prefix already taken off): itself when it is on the list, else the generic
 * one. Nothing the computer sends is kept as it came.
 */
export const worktreeReasonOf = (text: string | undefined): string => {
    const phrase = (text ?? "").trim();

    return WORKTREE_REASONS.has(phrase) ? phrase : WORKTREE_OTHER_REASON;
};

/** What a start asks of the computer, as the call's `worktree` key. */
export type WorktreeStart = {
    /** The branch of the chat this fork is of, which the new branch starts from. Never set with `branch`. */
    baseBranch?: string;
    /** The branch of an earlier session of this thread on this computer and folder, so a folder removed since is made again from it. */
    branch?: string;
    /** The work of another computer the new worktree begins with (`handoff-work.ts`). Never set with `branch` or `baseBranch`. */
    handoff?: HandoffStart;
    id: string;
    /** The folder itself is no answer: when no worktree can be made of it, nothing starts. */
    only?: true;
    /** The run of the chat, which the computer keeps with a worktree it makes: only such a one can be given up from another device (`lib/retire.ts`). */
    run?: string;
    /** The branch new work starts from in each repository of the project; the computer picks the one of its folder. Never set with another start. */
    startBranches?: StartBranch[];
};

/** The branch new work in one repository of a project starts from (`projectRepositories.defaultBranch`). */
export type StartBranch = {
    branch: string;
    /** The repository's address, as the project lists it. */
    repository: string;
};

/** What a caller that starts a session says about a worktree: that it wants one (and, for a fork, what it forks), or the id and branch it wants it to have. */
export interface WorktreeAsk {
    /** A fork's source branch (`acpSessions.worktreeBranch` of the chat it forks), when that chat's worktree is live on this computer and folder. Never with `branch`. */
    baseBranch?: string;
    /** The branch the worktree is to have, for a caller that names its own (with `id`). Only for a thread that has no worktree yet. */
    branch?: string;
    /** The work of another computer the worktree is made from. With an `id` of its own: a new worktree, whatever one the thread had. */
    handoff?: HandoffStart;
    /** The worktree's id, for a caller that makes it from more than the thread (eight lower-case hex digits). Only for a thread that has no worktree yet. */
    id?: string;
}

const WORKTREE_ID_SHAPE = /^[\da-f]{8}$/u;

/**
 * The branch the thread's worktree has on this computer and folder: the newest session there that reported one. A session that failed before it
 * opened reports none, and must not make the next start forget a branch an earlier session made (a new one would start from the folder's commit,
 * without the thread's work).
 */
const branchOnTarget = async (
    ctx: Pick<MutationCtx, "db">,
    threadId: Id<"threads">,
    deviceId: Id<"devices">,
    folderId: string,
    worktreeId: string,
): Promise<string | undefined> => {
    const { page } = await ctx.db.acpSessions.findMany({
        limit: SESSIONS_LOOKED_AT,
        orderBy: [{ _creationTime: "desc" }],
        where: { deviceId, folderId, threadId },
    });

    // Of this worktree: a chat that came back with its work has a new one, and the branch of the one before does not hold it.
    return page.find((session) => session.worktreeBranch !== undefined && session.worktreeId === worktreeId)?.worktreeBranch;
};

/** The branches new work starts from in the project the thread is in. One the computer would refuse is left out, so the start goes on without it. */
const startBranchesOf = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<StartBranch[]> => {
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });
    // As its owner reads it now: a project they have left since says nothing any more.
    const project = thread?.projectId && thread.userId ? await readableProject(ctx as MutationCtx, thread.projectId, thread.userId, { primary: true }) : null;

    if (project === null) {
        return [];
    }

    const branches = await projectStartBranches(ctx as MutationCtx, project._id);

    return branches.filter((entry) => isWorktreeBranch(entry.branch));
};

/** How many of a thread's newest sessions on one computer and folder are read for its branch. */
const SESSIONS_LOOKED_AT = 20;

/** The worktree the thread's next session goes on in: its newest session's, but for one a handoff was to make somewhere else and never did. */
const carriedWorktreeOf = async (
    ctx: Pick<MutationCtx, "db">,
    earlier: Session | null,
    args: { device: Pick<Doc<"devices">, "_id">; folderId: string; threadId: Id<"threads"> },
): Promise<string | undefined> => {
    if (earlier?.worktreeId === undefined) {
        return undefined;
    }

    const before = await worktreeBeforeHandoff(ctx, {
        deviceId: args.device._id,
        folderId: args.folderId,
        threadId: args.threadId,
        worktreeId: earlier.worktreeId,
    });

    return before === null ? earlier.worktreeId : before.worktreeId;
};

/**
 * What the new session of `threadId` asks of `device` for a worktree, or undefined when it asks for none.
 *
 * A thread that has had a worktree keeps asking for it: every new session of the thread (an agent switch, `/clear`, a reopen)
 * names the same id, so none can start in the shared folder instead. The branch rides along only when the earlier session ran on this
 * computer and folder, so a folder removed since is made again from it. A computer that cannot make a worktree (an older app, a server, a machine
 * paired by code) is refused here, before anything is written: the key is never left out of a start that needs it, because an older build
 * would drop it and start in the shared folder.
 *
 * `only` is for a chat that is one of several with the same task (`fan-out.ts`): the computer opens a folder that is no repository with a commit in the
 * folder itself otherwise, where two of them would write over each other. One that has a branch already, or takes the work of another computer, is made from that on a computer of any age.
 */
export const worktreeStartFor = async (
    ctx: Pick<MutationCtx, "db">,
    args: {
        ask?: WorktreeAsk;
        device: Pick<Doc<"devices">, "_id" | "hostProtocol" | "transport" | "viaDeviceId">;
        folderId: string;
        only?: boolean;
        /** The run the chat is one of (`acpSessions.fanOutId`). */
        run?: string;
        threadId: Id<"threads">;
    },
): Promise<WorktreeStart | undefined> => {
    const earlier: Session | null = await sessionOfThread(ctx, args.threadId);
    // A newest session marked `reopenInFolder` failed to move into its worktree: whatever starts next (a send, `/clear`, a switch) carries no id and
    // runs in the folder itself, and every session after it follows.
    const { ask } = args;
    const carried = earlier?.reopenInFolder === true || ask?.handoff !== undefined ? undefined : await carriedWorktreeOf(ctx, earlier, args);

    if (carried === undefined && ask === undefined) {
        return undefined;
    }

    if (
        carried === undefined &&
        ask !== undefined &&
        ((ask.id !== undefined && !WORKTREE_ID_SHAPE.test(ask.id)) ||
            (ask.branch !== undefined && !isWorktreeBranch(ask.branch)) ||
            (ask.branch !== undefined && ask.baseBranch !== undefined) ||
            (ask.handoff !== undefined && (ask.id === undefined || ask.branch !== undefined || ask.baseBranch !== undefined)))
    ) {
        throw new LunoraError("BAD_REQUEST", WORKTREE_OTHER_REASON);
    }

    if (!isWorktreeCapable(args.device)) {
        throw new LunoraError("BAD_REQUEST", WORKTREE_UNAVAILABLE_NOTICE, { data: { code: WORKTREE_UNAVAILABLE_CODE } });
    }

    const id = carried ?? ask?.id ?? (await worktreeIdOf(args.threadId));
    const branch = carried === undefined ? ask?.branch : await branchOnTarget(ctx, args.threadId, args.device._id, args.folderId, id);
    const baseBranch = carried === undefined ? ask?.baseBranch : undefined;
    // No session opened in the worktree yet: a start that comes after a failed one still names the work it is to be made from.
    const handoff =
        ask?.handoff ??
        (carried === undefined || branch !== undefined
            ? undefined
            : await pendingHandoffStart(ctx, { deviceId: args.device._id, folderId: args.folderId, threadId: args.threadId, worktreeId: id }));

    // Work from another computer is only ever checked out in a worktree, by an app of any age that takes it.
    const wantsOnly = args.only === true && handoff === undefined;
    const isOnly = wantsOnly && isWorktreeOnlyCapable(args.device);

    if (wantsOnly && !isOnly && branch === undefined) {
        throw new LunoraError("BAD_REQUEST", WORKTREE_UNAVAILABLE_NOTICE, { data: { code: WORKTREE_UNAVAILABLE_CODE } });
    }

    // The computer makes a new branch: a first start, or one after a start that failed before it had made any (the thread then already has an id).
    const isNew = branch === undefined && baseBranch === undefined && handoff === undefined;
    const startBranches = isNew && isStartBranchCapable(args.device) ? await startBranchesOf(ctx, args.threadId) : [];

    return {
        id,
        ...(branch !== undefined && { branch }),
        ...(baseBranch !== undefined && { baseBranch }),
        ...(handoff !== undefined && { handoff }),
        ...(isOnly && { only: true as const }),
        ...(args.run !== undefined && isRetireCapable(args.device) && { run: args.run }),
        ...(startBranches.length > 0 && { startBranches }),
    };
};

/** `error.data.code` of a start refused because the computer cannot make a worktree. */
export const WORKTREE_UNAVAILABLE_CODE = "WORKTREE_UNAVAILABLE";

/** The session row says its worktree failed, with a phrase from the list. Only while the session is still starting: a worktree that is live is not marked failed by a late report. */
export const markWorktreeFailed = async (ctx: Pick<MutationCtx, "db">, session: Session, text: string | undefined): Promise<void> => {
    if (session.worktreeId === undefined || session.worktreeState === "active") {
        return;
    }

    await ctx.db.patch("acpSessions", session._id, { worktreeReason: worktreeReasonOf(text), worktreeState: "failed" });
};
