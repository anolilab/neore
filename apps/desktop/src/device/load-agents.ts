/**
 * Which running coding agent session uses the most memory, and which the most processor, while this computer raises
 * that warning. Per agent, its session id, its name and one number leave this module: no path, process name, command
 * line or argument is read. The figures come from the core (`device-core/src/usage.rs`), which asks the system for our own
 * processes only.
 *
 * A session is its agent's process, the shells of the commands the app runs for it in terminals (which are no children
 * of the agent) and everything below them. Memory is asked of every live session, an idle one keeping what it holds;
 * the processor only of a session that runs a turn.
 *
 * What an ended process used is partly gone from the table. When that could change who used the most processor (a
 * command of the app's ended, or the figures do not add up), nobody is named for it.
 */
import { availableParallelism, totalmem } from "node:os";

import { descendantsOf } from "../acp/ports/process-table";
import { loadProcessUsage } from "./addon";
import type { LoadWarnings } from "./load";
import { LOAD_MIN_INTERVAL_MS, LOAD_STALE_MS } from "./load";

export interface AgentSessionProcess {
    agentName: string;
    /** Whether it runs a turn. */
    busy: boolean;
    /** How many of the commands the app ran for it in terminals no longer run. */
    commandsEnded: number;
    /** Where the session's process trees start. */
    pids: number[];
    sessionId: string;
    turnId?: string;
}

export interface HeaviestAgent {
    agent: string;
    /** Memory in MiB, or the share of all processor cores in percent. */
    amount: number;
    sessionId: string;
    /** The turn that ran when it was measured: the only one a Stop beside the warning may end. */
    turnId?: string;
}

export interface HeaviestAgents {
    cpu?: HeaviestAgent;
    memory?: HeaviestAgent;
}

/** A process by its pid and its start, which together name it for good: a pid is used again. */
export interface ProcessIdentity {
    pid: number;
    /** Only to be compared, and given back to the reader. */
    started: number;
}

/** The figures are missing where the system does not tell them: the process ended just now, or runs as another user. */
export interface ProcessUsage extends ProcessIdentity {
    /** Seconds of processor time it has used itself. It only grows, so a share needs two readings. */
    cpu?: number;
    memoryKb?: number;
    ppid: number;
    /** The seconds of the children it has waited for, theirs included. Windows keeps no such count. */
    reaped?: number;
}

export interface ProcessReader {
    cores: number;
    /** The processes in `roots`, everything below them, and those in `known` that still run, wherever they stand now. */
    table: (roots: number[], known: ProcessIdentity[]) => Promise<ProcessUsage[]>;
    totalMemoryKb: number;
}

/** The page gives the whole report 2 seconds, and the disk may take one of them. */
const DEADLINE_MS = 500;
/** Below these an agent is not what the computer is short of, and the warning stays general. */
const MIN_CPU_PERCENT = 10;

/**
 * A session's share can be only the least it used: Windows does not tell what an ended process used, and no system what one of
 * another user does. Beside others that ran, half of the computer is then the one share that nobody else can have beaten.
 */
const MIN_CPU_PERCENT_BESIDE_OTHERS = 50;
const MIN_MEMORY_SHARE = 0.05;

/** `undefined` without the core's addon: the warnings stay general then. */
export const systemProcessReader = (load: typeof loadProcessUsage = loadProcessUsage): ProcessReader | undefined => {
    try {
        return { cores: availableParallelism(), table: load(), totalMemoryKb: totalmem() / 1024 };
    } catch {
        return undefined;
    }
};

/** The session with the largest amount; none when that is below `floor`. */
const heaviest = (amounts: { amount: number; session: AgentSessionProcess }[], floor: number): HeaviestAgent | undefined => {
    const [first] = amounts.toSorted((left, right) => right.amount - left.amount);

    if (first === undefined || first.amount < floor) {
        return undefined;
    }

    const { agentName, sessionId, turnId } = first.session;

    return { agent: agentName, amount: Math.round(first.amount), sessionId, ...(turnId !== undefined && { turnId }) };
};

interface SessionTree {
    rows: ProcessUsage[];
    session: AgentSessionProcess;
}

const identity = ({ pid, started }: ProcessIdentity): string => `${String(pid)}:${String(started)}`;

/** Half a clock tick, so that adding up seconds does not read as a loss. */
const NO_LESS_THAN = -0.005;
/** Room above every core busy all along, for a clock read a moment off the table. */
const ROUNDING_MARGIN = 1.1;

/**
 * The processor seconds a session used since the last reading, judged process by process: one that ended takes its
 * history with it, so a sum of the session's totals would fall and name somebody else. `undefined` when what it used is
 * not known: a process holds less of its ended children than was deducted from it (the child was waited for by somebody
 * else, an orphan), an unknown part of what it holds was used before (a child ended whose figures the system did not
 * tell), or it is more than `most`, what the computer can have done since (a child read before its parent took it over
 * is counted in both). A process without figures counts as nothing: see {@link isLeastOnly}.
 */
const spentSince = (
    rows: ProcessUsage[],
    before: ProcessUsage[],
    table: ReadonlyMap<string, ProcessUsage>,
    living: ReadonlySet<string>,
    most: number,
): number | undefined => {
    const byPid = new Map<number, ProcessUsage>();

    for (const row of table.values()) {
        byPid.set(row.pid, row);
    }

    // Whoever waited for an ended child now holds its whole life, the part before the last reading included.
    const carried = new Map<string, number>();
    const gone = before.filter((row) => !living.has(identity(row)));

    for (const ended of gone) {
        let parent = byPid.get(ended.ppid);

        // Bounded: a table read while pids are reused could loop.
        for (let steps = 0; parent !== undefined && !living.has(identity(parent)) && steps < table.size; steps += 1) {
            parent = byPid.get(parent.ppid);
        }

        if (parent !== undefined) {
            carried.set(identity(parent), (carried.get(identity(parent)) ?? 0) + (ended.cpu ?? 0) + (ended.reaped ?? 0));
        }
    }

    // One that was there without figures did an unknown part of them before.
    const isUnread = (row: ProcessUsage): boolean => table.has(identity(row)) && table.get(identity(row))?.cpu === undefined && row.cpu !== undefined;

    if (gone.some((row) => row.cpu === undefined) || rows.some((row) => isUnread(row))) {
        return undefined;
    }

    let spent = 0;

    for (const row of rows) {
        // A process that was not there counts from its start.
        const earlier = table.get(identity(row));
        const own = (row.cpu ?? 0) - (earlier?.cpu ?? 0);
        // Where no process holds what its children used, nothing was deducted either.
        const reaped = row.reaped === undefined ? 0 : row.reaped - (earlier?.reaped ?? 0) - (carried.get(identity(row)) ?? 0);

        if (reaped < NO_LESS_THAN || own + reaped > most) {
            return undefined;
        }

        spent += Math.max(0, own) + Math.max(0, reaped);
    }

    return spent;
};

/** Whether some of what the session used cannot be seen. A process without figures has no `reaped` either. */
const isLeastOnly = ({ rows }: SessionTree): boolean => rows.some((row) => row.reaped === undefined);

/** `used` cores out of the computer's `cores`, in percent. */
const percentOf = (used: number, cores: number): number => Math.min(100, (used / cores) * 100);

/**
 * The session that used the most processor since the reading in `before`; nobody when one of them cannot be told, as it
 * may be that one.
 */
const busiestSince = (
    running: SessionTree[],
    before: { table: Map<string, ProcessUsage>; trees: Map<string, ProcessUsage[]> },
    living: ReadonlySet<string>,
    { cores, elapsed }: { cores: number; elapsed: number },
): HeaviestAgent | undefined => {
    const spent = running.map(({ rows, session }) => {
        // A session opened since the last reading has no processes there: each counts from its start.
        const earlier = before.trees.get(session.sessionId) ?? [];

        return { seconds: spentSince(rows, earlier, before.table, living, elapsed * cores * ROUNDING_MARGIN), session };
    });
    const known = spent.flatMap(({ seconds, session }) =>
        (seconds === undefined ? [] : [{ amount: percentOf(seconds / elapsed, cores), session }]),
    );

    if (known.length < spent.length) {
        return undefined;
    }

    return heaviest(known, running.length > 1 && running.some((tree) => isLeastOnly(tree)) ? MIN_CPU_PERCENT_BESIDE_OTHERS : MIN_CPU_PERCENT);
};

export const createAgentLoadSampler = (reader: ProcessReader | undefined, now: () => number = Date.now) => {
    /** The reading the next processor share is judged against, and what was answered then. */
    let baseline: { at: number; busiest?: HeaviestAgent; table: Map<string, ProcessUsage>; trees: Map<string, ProcessUsage[]> } | undefined;
    /** How many commands of each session had ended at the last processor reading, or the last report without that warning. */
    let endedAtLast = new Map<string, number>();

    const countsOf = (sessions: AgentSessionProcess[]): Map<string, number> => new Map(sessions.map(({ commandsEnded, sessionId }) => [sessionId, commandsEnded]));

    const hasCommandEnded = (sessions: AgentSessionProcess[]): boolean =>
        sessions.some(({ commandsEnded, sessionId }) => commandsEnded !== (endedAtLast.get(sessionId) ?? 0));

    const busiestOf = (trees: SessionTree[], table: ProcessUsage[], sessions: AgentSessionProcess[], source: ProcessReader): HeaviestAgent | undefined => {
        const running = trees.filter(({ session }) => session.busy);
        // A root that ended since the sessions were asked is as lost as a command that ended before.
        const living = new Set(table.map((row) => identity(row)));
        const pids = new Set(table.map((row) => row.pid));
        const isLost = hasCommandEnded(sessions) || sessions.some((session) => session.pids.some((pid) => !pids.has(pid)));
        const at = now();
        const age = baseline === undefined ? undefined : at - baseline.at;

        // Too soon after the last reading for a fair share: answer as then, if the same turn still runs.
        if (age !== undefined && age >= 0 && age < LOAD_MIN_INTERVAL_MS) {
            const last = baseline?.busiest;
            const isSameTurn = running.some(({ session }) => session.sessionId === last?.sessionId && session.turnId === last?.turnId);

            return !isLost && isSameTurn ? last : undefined;
        }

        endedAtLast = countsOf(sessions);

        const before = age !== undefined && age > 0 && age <= LOAD_STALE_MS ? baseline : undefined;
        const busiest =
            before === undefined || isLost
                ? undefined
                : busiestSince(running, before, living, { cores: source.cores, elapsed: (at - before.at) / 1000 });

        baseline = {
            at,
            ...(busiest !== undefined && { busiest }),
            table: new Map(table.map((row) => [identity(row), row])),
            trees: new Map(trees.map(({ rows, session }) => [session.sessionId, rows])),
        };

        return busiest;
    };

    const largestOf = (trees: SessionTree[], source: ProcessReader): HeaviestAgent | undefined =>
        heaviest(
            trees.map(({ rows, session }) => {
                return { amount: rows.reduce((sum, row) => sum + (row.memoryKb ?? 0), 0) / 1024, session };
            }),
            (source.totalMemoryKb * MIN_MEMORY_SHARE) / 1024,
        );

    const measure = async (sessions: AgentSessionProcess[], warnings: LoadWarnings, source: ProcessReader): Promise<HeaviestAgents> => {
        const known = Array.from(baseline?.table.values() ?? [], ({ pid, started }) => {
            return { pid, started };
        });
        const table = await source.table(
            sessions.flatMap(({ pids }) => pids),
            known,
        );
        const byPid = new Map(table.map((row) => [row.pid, row]));
        const trees = sessions.flatMap((session) => {
            const roots = session.pids.flatMap((pid) => byPid.get(pid) ?? []);
            const found = roots.flatMap((root) => [root, ...descendantsOf(table, root.pid)]);
            // One root may stand below another (a terminal's shell under the agent): each process counts once.
            const rows = Object.values(Object.fromEntries(found.map((row) => [row.pid, row])));

            return rows.length === 0 ? [] : [{ rows, session }];
        });
        const cpu = warnings.highCpu ? busiestOf(trees, table, sessions, source) : undefined;
        const memory = warnings.lowMemory ? largestOf(trees, source) : undefined;

        return { ...(cpu !== undefined && { cpu }), ...(memory !== undefined && { memory }) };
    };

    /** Never fails and never holds the report up: a reading that cannot be had leaves the warning general. */
    return async (sessions: AgentSessionProcess[], warnings: LoadWarnings): Promise<HeaviestAgents> => {
        // No reading to keep. The counts are taken all the same, so that what ended before the warning does not count against it.
        if (!warnings.highCpu) {
            baseline = undefined;
            endedAtLast = countsOf(sessions);
        }

        if (reader === undefined || sessions.length === 0 || !(warnings.highCpu || warnings.lowMemory)) {
            return {};
        }

        const read = async (): Promise<HeaviestAgents> => {
            try {
                return await measure(sessions, warnings, reader);
            } catch {
                return {};
            }
        };

        let timer: ReturnType<typeof setTimeout> | undefined;

        try {
            return await Promise.race([
                read(),
                new Promise<HeaviestAgents>((resolve) => {
                    timer = setTimeout(resolve, DEADLINE_MS, {});
                }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    };
};
