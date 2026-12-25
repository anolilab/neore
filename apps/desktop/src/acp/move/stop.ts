import type { MoveEnvironment, MoveRun } from "./environment";
import { MOVE_MARGIN_MS, MoveRefused } from "./types";

/** What ends a call before it is done: its own deadline (less the margin an undo and the answer need), the app stopping the run, the session closing. */
export interface Stop {
    /** Takes a run of the app into account: its signal stops this call too. */
    attach: (run: MoveRun) => void;
    /** Throws when the call must end now. */
    check: () => void;
    dispose: () => void;
    signal: AbortSignal;
    /** What a stop that landed inside a step is told as. */
    stopped: () => MoveRefused;
}

/** The clock, and whether a session is still open. */
interface StopEnvironment {
    now?: MoveEnvironment["now"];
    sessions: Pick<MoveEnvironment["sessions"], "isOpen">;
}

/** `sessionId` is absent for work no session is needed for. */
export const stopFor = (env: StopEnvironment, expiresAt: number, sessionId: string | undefined): Stop => {
    const now = env.now ?? Date.now;
    const deadline = expiresAt - MOVE_MARGIN_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort();
    }, Math.max(0, deadline - now()));
    const stopped = (): MoveRefused => new MoveRefused(now() >= deadline ? "deadline" : "failed");

    return {
        attach: (run) => {
            run.signal.addEventListener("abort", () => {
                controller.abort();
            });

            if (run.signal.aborted) {
                controller.abort();
            }
        },
        check: () => {
            if (controller.signal.aborted || now() >= deadline) {
                throw stopped();
            }

            if (sessionId !== undefined && !env.sessions.isOpen(sessionId)) {
                throw new MoveRefused("session_gone");
            }
        },
        dispose: () => {
            clearTimeout(timer);
        },
        signal: controller.signal,
        stopped,
    };
};

/** A stop that lands inside a git step reads there as a deadline or a failure: it is told as what it was. */
export const asStopped = (error: unknown, stop: Stop): unknown => {
    if (stop.signal.aborted && (!(error instanceof MoveRefused) || error.phrase === "deadline")) {
        return stop.stopped();
    }

    return error;
};
