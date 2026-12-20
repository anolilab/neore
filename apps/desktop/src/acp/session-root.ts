import type { AcpApprovals, AcpConsent, AcpWorktree } from "./types";
import type { WorktreeLocks } from "./worktree-locks";
import { worktreeKey } from "./worktree-locks";

/**
 * Which approval covers a session's folder, for the main process to keep the right sessions open. The core decides
 * (`consent_for` in `packages/device-core/src/acp_worktree.rs`): this is the same rule read from its view, so a
 * session is closed the moment the core would refuse its folder, and never kept past it.
 *
 * A folder is covered by an approval of the agent for exactly that path, or is the registered worktree of a folder the
 * agent is approved for while that folder's `worktrees` switch is on.
 */
export interface Covering {
    consent: AcpConsent;
    /** Set when the folder is a worktree of the consent's folder. */
    worktree?: AcpWorktree;
}

const switchedOn = (view: AcpApprovals, folderId: string): boolean => view.folderFeatures?.[folderId]?.worktrees === true;

/** The worktrees of folders the agent is approved for (any agent, when none is named) whose switch is on. */
const coveredWorktrees = (view: AcpApprovals, agentKey?: string): Required<Covering>[] => {
    const covering: Required<Covering>[] = [];
    const registered = view.worktrees ?? [];

    for (const worktree of registered) {
        const consent = view.consents.find((candidate) => (agentKey === undefined || candidate.agentKey === agentKey) && candidate.folderId === worktree.folderId);

        if (consent !== undefined && switchedOn(view, worktree.folderId)) {
            covering.push({ consent, worktree });
        }
    }

    return covering;
};

/** What covers `agentKey` in `folder` (a canonical path), if anything: an exact match, never a prefix. */
export const coveringFor = (view: AcpApprovals, agentKey: string, folder: string): Covering | undefined => {
    const consent = view.consents.find((candidate) => candidate.agentKey === agentKey && candidate.folderPath === folder);

    if (consent !== undefined) {
        return { consent };
    }

    return coveredWorktrees(view, agentKey).find((candidate) => candidate.worktree.path === folder);
};

/** The repository and, when the core named one, the worktree of a commit call, as the core resolved them. */
export interface CommitTarget {
    folderId: string;
    folderPath: string;
    worktree?: { id: string; path: string };
}

/**
 * Where a commit may run now, or `undefined` when it may not: the repository the core named must still be an approved folder under that id,
 * and a worktree it named must still be registered under it with the folder's switch on, at the path the core gave. The core judged this when
 * it prepared the call; this is the same rule read again from its view, since either can have been withdrawn since.
 */
export const commitFolder = (view: AcpApprovals, target: CommitTarget): string | undefined => {
    const repo = view.consents.find((candidate) => candidate.folderId === target.folderId && candidate.folderPath === target.folderPath);

    if (repo === undefined) {
        return undefined;
    }

    if (target.worktree === undefined) {
        return repo.folderPath;
    }

    const { id, path } = target.worktree;

    return coveredWorktrees(view).find((covering) => covering.worktree.folderId === target.folderId && covering.worktree.id === id && covering.worktree.path === path)?.worktree.path;
};

/**
 * Registers a worktree's commit run (`begin`) inside the worktree's lock, as a session start does, and judges the registration again there: a
 * removal that holds the lock finishes first (the worktree is then gone: `undefined`), and one that waits for it finds the run and does not remove.
 */
export const beginCommitInWorktree = async <Run>(locks: WorktreeLocks, target: CommitTarget, view: () => AcpApprovals, begin: (folder: string) => Run): Promise<Run | undefined> => {
    if (target.worktree === undefined) {
        return undefined;
    }

    return await locks.run(worktreeKey(target.folderId, target.worktree.id), async () => {
        const folder = commitFolder(view(), target);

        return folder === undefined ? undefined : begin(folder);
    });
};

/** Every folder some approved agent may work in now, whichever agent: the approved folders and the registered worktrees of those whose switch is on. */
export const coveredPaths = (view: AcpApprovals): string[] => [...view.consents.map((consent) => consent.folderPath), ...coveredWorktrees(view).map((covering) => covering.worktree.path)];

/** Every folder `agentKey` may work in now: its approved folders, then the covered worktrees. */
export const coveredFolders = (view: AcpApprovals, agentKey: string): string[] => [
    ...view.consents.filter((consent) => consent.agentKey === agentKey).map((consent) => consent.folderPath),
    ...coveredWorktrees(view, agentKey).map((covering) => covering.worktree.path),
];
