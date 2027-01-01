import type { AcpCommand } from "./commands";
import type { FailedForOrigin } from "./early-sends";
import { HANDOFF_OPEN_WAIT_MS } from "./early-sends";
import type { OriginKind, OriginRefusal } from "./origin-prompts";
import { refusalWords } from "./origin-prompts";
import type { SetupStart } from "./setup/worktree-setup";
import { SETUP_OPEN_WAIT_MS, SETUP_SKIPPED_NOTES } from "./setup/worktree-setup";
import { AgentSignedOutError } from "./signed-out";
import type { StartModel } from "./start-model";
import { StartModelError } from "./start-model";
import type { UnacceptedStanding } from "./untrusted-project";
import { isUntrustedProject, ProjectNotAcceptedError, UNTRUSTED_FOR_CHAT } from "./untrusted-project";
import { worktreeKey } from "./worktree-locks";
import { WorktreeStartFailed } from "./worktree-start";

export type StartCommand = Extract<AcpCommand, { kind: "start" }>;

/**
 * A start called off before its agent: the pairing it was asked under went, a Stop came while its worktree was being made or while it waited
 * for its setup or for the worktree, or what nobody typed may not run any more (`because` says why). Neither the worktree nor the agent failed, so its session is closed as one that never opened. The message is
 * the app's own.
 */
export class StartCalledOff extends Error {
    public constructor(public readonly because?: { kind: OriginKind; refusal: OriginRefusal }) {
        super("the start was stopped before the agent began");
        this.name = "StartCalledOff";
    }
}

/** What a start the backend asked for uses of the rest of the app. */
export interface RequestedStartDependencies {
    /** Tells the backend the agent is signed out here, as a code the chat words itself; the person's own words for it stay on this computer. */
    agentSignedOut: (sessionId: string) => void;

    /**
     * Asked right before the agent is asked for, once the start has its folder and its setup is over: throws {@link StartCalledOff} when the
     * start was overtaken (the pairing it was asked under went, or, in a worktree, a Stop), so no agent starts.
     */
    assertStillWanted: (command: StartCommand) => void;
    /** Looked up when needed, inside the start: a platform that cannot run agents fails this start, as any other, and its receipt still leaves the log. */
    early: () => {
        expect: (sessionId: string, waitMs: number) => void;
        failed: (sessionId: string, reason: string, forOrigin?: FailedForOrigin) => void;
        /** Whether a message the person typed waits for this session. */
        holdsTyped: (sessionId: string) => boolean;
        opened: (sessionId: string) => void;
    };
    /** The command's receipt can leave the log: the agent opened, or failed to. */
    finished: () => Promise<void>;

    /**
     * The folder the agent runs in. The approved folder for an ordinary start; for a start that asks for a worktree, the thread's worktree, and it
     * throws when there is none to be had: the agent is then not started, in the approved folder or anywhere else. `onNewCheckout` is called when
     * this start made the worktree's checkout.
     */
    folderOf: (command: StartCommand, onNewCheckout: () => void) => Promise<string>;
    /** The saved history this start loads or forks may hold guidance an earlier process was sent. */
    guidanceMayBeHeld: boolean;
    log: (message: string, error: unknown) => void;

    manager: () => {
        startSession: (agentKey: string, agentLabel: string, folder: string, remote: { asks?: boolean; folderId: string; forkSessionId?: string; guidanceMayBeHeld?: boolean; model?: StartModel; nativeSessionId?: string; sessionId: string; startedByOrigin?: boolean; threadId: string; unwatched?: boolean }, assertStillWanted?: () => void) => Promise<string>;
        /** Says one of the app's own lines in the thread's session: to the chat, and to the agent with `isForAgent`. */
        tellThread: (threadId: string, note: string, options: { isForAgent: boolean }) => void;
    };
    /** Tells the backend, as a code the chat words itself, that the agent is not on the model the chat was started for, so nothing was sent to it. */
    modelNotTaken: (sessionId: string, problem: StartModelError["problem"]) => void;
    /** Told that the start runs, before anything else: a session of this id that an earlier run left is neither closed nor refused a message meanwhile (`owed-sessions.ts`). */
    poster: () => { startBegins: (sessionId: string) => void; startCalledOff: (sessionId: string) => void; startFailed: (sessionId: string) => void };

    /**
     * Tells the backend, as a code the chat words itself, that the project's own agent settings are not trusted here, and the person at this computer, who alone can
     * trust it.
     */
    projectUntrusted: (command: StartCommand, standing: UnacceptedStanding) => void;

    /** The repository's setup script in this start's worktree (`setup/worktree-setup.ts`). Absent where none is run: a server has no worktrees. */
    setup?: {
        /** Runs the script of a checkout this start made, if the person approved it. Never rejects. */
        begin: (command: StartCommand, worktree: string) => Promise<SetupStart | undefined>;

        /** Told of every start in a worktree before anything else, so a Stop finds it and its thread's run. */
        starting: (command: StartCommand) => void;
    };
    /** An API key made the chat with this start. */
    startedByOrigin: boolean;

    /** Nobody typed what this start is for: the agent starts only in a project that is what the person accepted, or without what the project tells it. */
    unwatched: boolean;
    /** Tells the backend the worktree this start asked for could not be made, so the session ends with a phrase instead of waiting out its grace. */
    worktreeFailed: (sessionId: string, phrase: string) => void;

    /**
     * Holds the worktree's lock (`WorktreeLocks.run`) while `work` runs. A start in a worktree finds or makes the folder and registers its session
     * under it, so a removal of that worktree (which waits for the lock, then looks for a running session) never deletes the folder between the
     * two. Absent where nothing removes worktrees.
     */
    worktreeLock?: <Result>(key: string, work: () => Promise<Result>) => Promise<Result>;
}

const openWaitOf = (worktree: NonNullable<StartCommand["worktree"]>): number => (worktree.handoff === undefined ? SETUP_OPEN_WAIT_MS : HANDOFF_OPEN_WAIT_MS);

/** A failed run is told to the agent too; a script that was not run only to the chat. */
const tellSetup = (note: string, threadId: string, dependencies: RequestedStartDependencies): void => {
    dependencies.manager().tellThread(threadId, note, { isForAgent: !SETUP_SKIPPED_NOTES.has(note) });
};

/** A script the agent does not wait for tells the session how it went once it has ended. */
const tellWhenEnded = async (ended: Promise<string | undefined>, threadId: string, dependencies: RequestedStartDependencies): Promise<void> => {
    const note = await ended;

    if (note !== undefined) {
        tellSetup(note, threadId, dependencies);
    }
};

/** Runs the setup of a checkout this start made and owes the thread its note. */
const setUpWorktree = async (command: StartCommand, folder: string, dependencies: RequestedStartDependencies): Promise<void> => {
    const setup = await dependencies.setup?.begin(command, folder);
    let note = setup !== undefined && "note" in setup ? setup.note : undefined;

    if (setup !== undefined && "ended" in setup && setup.hold) {
        // A setup can run longer than a message is otherwise kept for a session that is not open.
        dependencies.early().expect(command.sessionId, SETUP_OPEN_WAIT_MS);
        note = await setup.ended;
    }

    // Owed to the thread before anything that can fail: its next session reuses the worktree without running setup, and says this.
    if (note !== undefined) {
        tellSetup(note, command.threadId, dependencies);
    }

    // Listened to before the agent is asked for, so a run it does not wait for is heard of also when no agent starts.
    if (setup !== undefined && "ended" in setup && !setup.hold) {
        void tellWhenEnded(setup.ended, command.threadId, dependencies);
    }
};

/** What a start that was called off is to the kind of message it was made for; nothing for one the person stopped. */
const calledOffFor = ({ agentLabel }: StartCommand, error: unknown): FailedForOrigin | undefined => {
    const because = error instanceof StartCalledOff ? error.because : undefined;

    return because && { ...because, words: refusalWords(because.refusal, { agentLabel, kind: because.kind }) };
};

/** Tells the backend, the messages that wait and, over the project, the person here why no agent was started. */
const reportFailure = (command: StartCommand, dependencies: RequestedStartDependencies, error: unknown): void => {
    dependencies.log("[neore-desktop] a requested coding agent did not start:", error);

    if (error instanceof WorktreeStartFailed) {
        dependencies.worktreeFailed(command.sessionId, error.phrase);
    }

    if (error instanceof AgentSignedOutError) {
        dependencies.agentSignedOut(command.sessionId);
    }

    if (error instanceof StartModelError) {
        dependencies.modelNotTaken(command.sessionId, error.problem);
    }

    const isRefusedByCore = isUntrustedProject(error);
    const standing = error instanceof ProjectNotAcceptedError ? error.standing : isRefusedByCore && "untrusted";

    if (standing !== false) {
        dependencies.projectUntrusted(command, standing);
    }

    const forOrigin = standing === false ? calledOffFor(command, error) : { refusal: "project_untrusted" as const };

    dependencies.early().failed(
        command.sessionId,
        isRefusedByCore ? UNTRUSTED_FOR_CHAT : (error as Error).message,
        ...(forOrigin === undefined ? [] : [forOrigin]),
    );
    dependencies.poster().startFailed(command.sessionId);

    if (error instanceof StartCalledOff) {
        dependencies.poster().startCalledOff(command.sessionId);
    }
};

/**
 * Opens the session the backend asked for. The agent is started in the folder `folderOf` names and nowhere else; a failure to find or make that
 * folder ends the start, and the held messages fail with its reason.
 */
export const runRequestedStart = async (command: StartCommand, dependencies: RequestedStartDependencies): Promise<void> => {
    try {
        dependencies.poster().startBegins(command.sessionId);

        // A start in a worktree can take long (another computer's work to fetch, the checkout, the setup script, another start to wait behind):
        // its messages are kept meanwhile.
        if (command.worktree !== undefined) {
            dependencies.early().expect(command.sessionId, openWaitOf(command.worktree));
            dependencies.setup?.starting(command);
        }

        const open = async (): Promise<string> => {
            let isNewCheckout = false;
            const folder = await dependencies.folderOf(command, () => {
                isNewCheckout = true;
            });

            if (isNewCheckout) {
                await setUpWorktree(command, folder, dependencies);
            }

            dependencies.assertStillWanted(command);

            const start = async (unwatched: boolean): Promise<string> => await dependencies.manager().startSession(command.agentKey, command.agentLabel, folder, {
                ...(command.forkSessionId !== undefined && { forkSessionId: command.forkSessionId }),
                ...(command.asks === true && { asks: true }),
                ...(command.model !== undefined && { model: command.model }),
                ...(command.nativeSessionId !== undefined && { nativeSessionId: command.nativeSessionId }),
                folderId: command.folderId,
                guidanceMayBeHeld: dependencies.guidanceMayBeHeld,
                sessionId: command.sessionId,
                ...(dependencies.startedByOrigin && { startedByOrigin: true }),
                threadId: command.threadId,
                ...(unwatched && { unwatched: true }),
            }, () => dependencies.assertStillWanted(command));

            try {
                return await start(dependencies.unwatched);
            } catch (error) {
                // What the person typed into the chat meanwhile runs in the project as it is. What nobody typed is judged by itself when its turn comes.
                if (error instanceof ProjectNotAcceptedError && dependencies.early().holdsTyped(command.sessionId)) {
                    return await start(false);
                }

                throw error;
            }
        };
        // The folder is resolved and the session registered in one hold of the worktree's lock; a start that asks for no worktree has none to hold.
        const sessionId =
            command.worktree === undefined || dependencies.worktreeLock === undefined
                ? await open()
                : await dependencies.worktreeLock(worktreeKey(command.folderId, command.worktree.id), open);

        dependencies.early().opened(sessionId);
    } catch (error) {
        reportFailure(command, dependencies, error);
    } finally {
        await dependencies.finished();
    }
};
