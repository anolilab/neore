import type { AcpApprovals, AcpConsent, AcpWorktree } from "./types";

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

/** The worktrees of folders the agent is approved for whose switch is on. */
const coveredWorktrees = (view: AcpApprovals, agentKey: string): Required<Covering>[] => {
    const covering: Required<Covering>[] = [];
    const registered = view.worktrees ?? [];

    for (const worktree of registered) {
        const consent = view.consents.find((candidate) => candidate.agentKey === agentKey && candidate.folderId === worktree.folderId);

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

/** Every folder `agentKey` may work in now: its approved folders, then the covered worktrees. */
export const coveredFolders = (view: AcpApprovals, agentKey: string): string[] => [
    ...view.consents.filter((consent) => consent.agentKey === agentKey).map((consent) => consent.folderPath),
    ...coveredWorktrees(view, agentKey).map((covering) => covering.worktree.path),
];
