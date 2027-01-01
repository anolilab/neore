/**
 * What an agent started while it worked on a run nobody was there for, and that still runs: a development server, a watcher. Its worktree is not taken away under such a
 * program. The programs of the agent itself are those that were there right before it got the instructions. Where the computer does not tell, there may be one.
 */
import type { ProcessReader } from "../device/load-agents";
import { identity } from "../device/usage/spent";
import { descendantsOf } from "./ports/process-table";

/** The sessions remembered. */
const MAX_SESSIONS = 100;

export class RunPrograms {
    private readonly before = new Map<string, ReadonlySet<string>>();

    public constructor(private readonly read: ProcessReader["table"] | undefined) {}

    /** Remembers what runs for a session before its agent begins. Never rejects. */
    public async note(sessionId: string, pids: number[]): Promise<void> {
        const running = await this.runningIn(pids);

        if (running !== undefined) {
            this.before.set(sessionId, new Set(running));
        }

        // The oldest goes first: far fewer runs than this work at once.
        const [oldest] = this.before.keys();

        if (oldest !== undefined && this.before.size > MAX_SESSIONS) {
            this.before.delete(oldest);
        }
    }

    /** Whether something runs for the session that did not then. */
    public async hasNew(sessionId: string, pids: number[]): Promise<boolean> {
        const before = this.before.get(sessionId);
        const running = before && (await this.runningIn(pids));

        return before === undefined || running === undefined || running.some((program) => !before.has(program));
    }

    private async runningIn(pids: number[]): Promise<string[] | undefined> {
        if (this.read === undefined || pids.length === 0) {
            return undefined;
        }

        try {
            const table = await this.read(pids, [], []);

            return pids
                .flatMap((pid) => descendantsOf(table, pid))
                .filter(({ hasEnded }) => !hasEnded)
                .map((program) => identity(program));
        } catch {
            return undefined;
        }
    }
}
