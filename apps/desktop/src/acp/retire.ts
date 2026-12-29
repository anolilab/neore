/**
 * Carries out `acp_retire`: of the chats one message was sent to, the person kept another one. This chat's agent is ended, what its worktree holds is committed
 * to its branch, and the worktree is removed; or it stays, and the answer says why. All of it inside the worktree's lock and through the app's one removal
 * (`WorktreeSweep.retire`), which looks again after the commit and never forces.
 *
 * The call's word alone removes nothing. The core judges the ids against its own registry (`acp_retire.rs`: the chat the worktree was made for, the run
 * that chat is of, that it is not the kept one, the folder's approval and switch) when the call comes and, through `mayGoOn`, again before each step, as long as
 * the call's time is not over.
 *
 * Asked again after it was cut off anywhere, it goes on where it stopped: an agent that is gone needs no ending, work that is committed no commit, and a
 * removal that was begun is settled first.
 */
import type { RetireReason } from "./retire-reasons";
import { isRetireReason } from "./retire-reasons";
import type { AcpWorktree } from "./types";
import type { RemoveResult } from "./worktree";
import { STILL_REMOVING } from "./worktree-registry";
import type { WorktreeHead } from "./worktree-save";
import type { RetireFinding, WorktreeSweep } from "./worktree-sweep";

/** What is left of the call's time for the answer to be signed and sent. */
const ANSWER_MARGIN_MS = 20_000;

export interface RetireRequest {
    folderId: string;
    /** The chat that is kept: its worktree is never this one. */
    keptThreadId: string;
    runId: string;
    /** The chat that goes. */
    threadId: string;
    worktreeId: string;
}

/**
 * The document the core signs. `branch` and `commit` are where the work is, both or neither: a branch that is only guessed is not named. With
 * `loose_commits`, `commit` alone is the one that is on no branch, so the person can put one on it.
 */
export type RetireAnswer = Partial<WorktreeHead> & ({ phrase: "removed" } | { phrase: "stayed"; reason: RetireReason });

export interface RetireEnvironment {
    /** Ends every session of the chat or in its worktree, and says whether their processes are all gone. */
    closeSessions: (worktree: AcpWorktree) => Promise<boolean>;
    core: { acpRetireRefusal: (folderId: string, worktreeId: string, threadId: string, runId: string, keptThreadId: string) => string | null };
    /** Whether the pairing the call was made under is over. */
    isPairingOver: () => boolean;
    log?: (message: string) => void;
    /** Cancelled by a quit or an unpair: no commit goes on then, and nothing is removed. A removal git has begun is not stopped. */
    signal: AbortSignal;
    sweep: Pick<WorktreeSweep, "retire">;
}

/** What the inspection or git had against the removal. */
const reasonOfResult = (result: RemoveResult): RetireReason => {
    if (result.status === "in_use") {
        return "in_use";
    }

    if (result.status !== "kept") {
        return "half_removed";
    }

    const { inspection } = result;

    if (inspection.status !== "unsaved") {
        return "unreadable";
    }

    const { hidden, ignoredFiles, inProgress, repositories, tracked, unreachable, untracked } = inspection;

    // Came after the commit, or is nothing a commit can hold.
    if (inProgress || unreachable || tracked + untracked > 0) {
        return "unsaved";
    }

    if (repositories > 0) {
        return "own_repository";
    }

    if (hidden > 0) {
        return "hidden_files";
    }

    return ignoredFiles > 0 ? "ignored_files" : "unsaved";
};

const reasonOf = ({ outcome, reason, result }: RetireFinding): RetireReason => {
    if (reason !== undefined) {
        return reason;
    }

    if (outcome.status === "stopped") {
        return "half_removed";
    }

    if (result !== undefined) {
        return reasonOfResult(result);
    }

    if (outcome.status === "refused") {
        return "agent_running";
    }

    return "message" in outcome && outcome.message === STILL_REMOVING ? "still_removing" : "git_refused";
};

/** The runs a person keeps a chat of right now: two devices that chose differently are not both answered. */
export class KeptChats {
    private readonly now = new Map<string, { count: number; threadId: string }>();

    /** Holds the choice until the returned function is called; `undefined` while another chat of the run is being kept. */
    public hold(runId: string, threadId: string): (() => void) | undefined {
        const held = this.now.get(runId) ?? { count: 0, threadId };

        if (held.threadId !== threadId) {
            return undefined;
        }

        held.count += 1;
        this.now.set(runId, held);

        return () => {
            held.count -= 1;

            if (held.count === 0) {
                this.now.delete(runId);
            }
        };
    }
}

const stayed = (reason: RetireReason, head?: Partial<WorktreeHead>): RetireAnswer => {
    return { ...head, phrase: "stayed", reason };
};

const retireHeld = async (request: RetireRequest, env: RetireEnvironment, expiresAt: number): Promise<RetireAnswer> => {
    const { folderId, keptThreadId, runId, threadId, worktreeId } = request;
    const timeLeft = Math.max(0, expiresAt - Date.now() - ANSWER_MARGIN_MS);
    let known: AcpWorktree | undefined;

    const mayGoOn = (): RetireReason | undefined => {
        // The person was told that nothing came of it, and may be at work in that chat again, or have kept it.
        if (Date.now() >= expiresAt) {
            return "too_late";
        }

        if (env.signal.aborted || env.isPairingOver()) {
            return "pairing_changed";
        }

        const refused = env.core.acpRetireRefusal(folderId, worktreeId, threadId, runId, keptThreadId);

        if (refused === null) {
            return undefined;
        }

        return isRetireReason(refused) ? refused : "failed";
    };

    const found = await env.sweep.retire(folderId, worktreeId, {
        mayGoOn,
        prepare: async (worktree) => {
            known = worktree;

            const refused = mayGoOn();

            if (refused !== undefined) {
                return refused;
            }

            return (await env.closeSessions(worktree)) ? undefined : "agent_running";
        },
        signal: AbortSignal.any([env.signal, AbortSignal.timeout(timeLeft)]),
    });
    const { head, loose, outcome } = found;

    if (outcome.status === "removed" || outcome.status === "missing") {
        // Gone before this call: the removal that was cut off wrote down where the work is.
        return { ...(head ?? known?.work), phrase: "removed" };
    }

    if (known === undefined) {
        return stayed("not_registered");
    }

    return loose === undefined ? stayed(reasonOf(found), head) : stayed("loose_commits", { commit: loose });
};

/** Never throws, and answers no text of an error: a git line or a file error carries paths. */
export const retireWorktree = async (request: RetireRequest, env: RetireEnvironment, kept: KeptChats, expiresAt: number): Promise<RetireAnswer> => {
    const release = kept.hold(request.runId, request.keptThreadId);

    if (release === undefined) {
        return stayed("other_kept");
    }

    try {
        return await retireHeld(request, env, expiresAt);
    } catch (error) {
        env.log?.(`acp_retire: ${error instanceof Error ? error.constructor.name : typeof error}`);

        return stayed("failed");
    } finally {
        release();
    }
};
