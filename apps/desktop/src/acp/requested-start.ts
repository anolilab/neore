import type { AcpCommand } from "./commands";
import { WorktreeStartFailed } from "./worktree-start";

export type StartCommand = Extract<AcpCommand, { kind: "start" }>;

/** What a start the backend asked for uses of the rest of the app. */
export interface RequestedStartDependencies {
    /** Looked up when needed, inside the start: a platform that cannot run agents fails this start, as any other, and its receipt still leaves the log. */
    early: () => { failed: (sessionId: string, reason: string) => void; opened: (sessionId: string) => void };
    /** The command's receipt can leave the log: the agent opened, or failed to. */
    finished: () => Promise<void>;

    /**
     * The folder the agent runs in. The approved folder for an ordinary start; for a start that asks for a worktree, the thread's worktree, and it
     * throws when there is none to be had: the agent is then not started, in the approved folder or anywhere else.
     */
    folderOf: (command: StartCommand) => Promise<string>;
    /** The saved history this start loads or forks may hold guidance an earlier process was sent. */
    guidanceMayBeHeld: boolean;
    log: (message: string, error: unknown) => void;
    manager: () => { startSession: (agentKey: string, agentLabel: string, folder: string, remote: { forkSessionId?: string; guidanceMayBeHeld?: boolean; nativeSessionId?: string; sessionId: string; threadId: string }) => Promise<string> };
    /** Tells the backend the worktree this start asked for could not be made, so the session ends with a phrase instead of waiting out its grace. */
    worktreeFailed: (sessionId: string, phrase: string) => void;
}

/**
 * Opens the session the backend asked for. The agent is started in the folder `folderOf` names and nowhere else; a failure to find or make that
 * folder ends the start, and the held messages fail with its reason.
 */
export const runRequestedStart = async (command: StartCommand, dependencies: RequestedStartDependencies): Promise<void> => {
    try {
        const folder = await dependencies.folderOf(command);
        const sessionId = await dependencies.manager().startSession(command.agentKey, command.agentLabel, folder, {
            ...(command.forkSessionId !== undefined && { forkSessionId: command.forkSessionId }),
            ...(command.nativeSessionId !== undefined && { nativeSessionId: command.nativeSessionId }),
            guidanceMayBeHeld: dependencies.guidanceMayBeHeld,
            sessionId: command.sessionId,
            threadId: command.threadId,
        });

        dependencies.early().opened(sessionId);
    } catch (error) {
        dependencies.log("[neore-desktop] a requested coding agent did not start:", error);

        if (error instanceof WorktreeStartFailed) {
            dependencies.worktreeFailed(command.sessionId, error.phrase);
        }

        dependencies.early().failed(command.sessionId, (error as Error).message);
    } finally {
        await dependencies.finished();
    }
};
