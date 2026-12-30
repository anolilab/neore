/**
 * Ends the agents of runs nobody was there for once they have been quiet for long. This app takes a few agents at a time, and a run leaves one behind each time: without
 * this the ninth run of a day could not start. The chat goes on from its saved session, as after a restart of the app. An agent of a chat that somebody started or wrote
 * in is never ended here (`AgentSession.quietRunSince`). Reasoning: `docs/agents/unattended-runs.md`.
 */
import type { RunPrograms } from "./run-programs";

const MINUTE_MS = 60_000;

/** How long such an agent is quiet before it is ended. */
const QUIET_MS = 60 * MINUTE_MS;

/** The same while another agent waits for its place. */
const QUIET_FOR_ROOM_MS = 10 * MINUTE_MS;

/** How often they are looked at: a program that an agent left can have ended this much before it is known. */
const LOOK_MS = 5 * MINUTE_MS;

/** An agent of a run that has nothing to do. */
export interface QuietRun {
    /** Where its processes start. */
    pids: number[];
    sessionId: string;
    /** When it was last heard of, epoch ms. */
    since: number;
}

export interface QuietRunsOptions {
    log?: (message: string) => void;
    now?: () => number;
    programs: Pick<RunPrograms, "hasNew">;
    /** Ends one and keeps its chat, if it is still as quiet as it was found. Whether it did. */
    rest: (run: QuietRun) => Promise<boolean>;
    runs: () => QuietRun[];
}

export class QuietRuns {
    /** When a program that an agent left was last seen at work, by session. */
    private readonly workedAt = new Map<string, number>();

    private timer: ReturnType<typeof setInterval> | undefined;

    /** The looks go one after the other: two starts that wait for a place get two. */
    private last: Promise<unknown> = Promise.resolve();

    public constructor(private readonly options: QuietRunsOptions) {}

    /** Looks every {@link LOOK_MS} from now on. */
    public start(): void {
        this.timer ??= setInterval(() => {
            void this.endQuiet();
        }, LOOK_MS);
        this.timer.unref();
    }

    /** Ends all that were quiet for an hour. Never rejects. */
    public async endQuiet(): Promise<void> {
        await this.inTurn(async () => {
            const quiet = await this.quietFor(QUIET_MS);

            for (const run of quiet) {
                // eslint-disable-next-line no-await-in-loop -- one agent at a time
                await this.options.rest(run);
            }
        });
    }

    /** Ends the one that was quiet for longest, of those that were for ten minutes, while there is no place for another agent. Never rejects. */
    public async makeRoom(isFull: () => boolean): Promise<void> {
        await this.inTurn(async () => {
            const quiet = await this.quietFor(QUIET_FOR_ROOM_MS);

            for (const run of quiet) {
                if (!isFull()) {
                    return;
                }

                // eslint-disable-next-line no-await-in-loop -- the next one goes only where this one could not
                await this.options.rest(run);
            }
        });
    }

    /** The longest quiet one first. */
    private async quietFor(ms: number): Promise<QuietRun[]> {
        const now = (this.options.now ?? Date.now)();
        const runs = this.options.runs();
        const known = new Set(runs.map(({ sessionId }) => sessionId));

        for (const sessionId of this.workedAt.keys()) {
            if (!known.has(sessionId)) {
                this.workedAt.delete(sessionId);
            }
        }

        await Promise.all(
            runs.map(async ({ pids, sessionId }) => {
                if (await this.options.programs.hasNew(sessionId, pids)) {
                    this.workedAt.set(sessionId, now);
                }
            }),
        );

        const quietSince = ({ sessionId, since }: QuietRun): number => Math.max(since, this.workedAt.get(sessionId) ?? 0);

        return runs.filter((run) => now - quietSince(run) >= ms).toSorted((left, right) => quietSince(left) - quietSince(right));
    }

    private async inTurn(work: () => Promise<void>): Promise<void> {
        const before = this.last;
        const mine = (async () => {
            await before;

            try {
                await work();
            } catch (error) {
                this.options.log?.(`[acp-host] the quiet agents of runs were not looked at: ${error instanceof Error ? error.message : String(error)}`);
            }
        })();

        this.last = mine;
        await mine;
    }
}
