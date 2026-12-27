/**
 * Which running coding agent session uses the most memory, and which the most processor, while this computer raises
 * that warning. Per agent, its session id, its name and one number leave this module: no path, process name, command
 * line or argument is read.
 *
 * A session is its agent's process, the shells of the commands the app runs for it in terminals (which are no children
 * of the agent) and everything below them. Memory is asked of every live session, an idle one keeping what it holds;
 * the processor only of a session that runs a turn.
 */
import { readdir, readFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";

import { descendantsOf } from "../acp/ports/process-table";
import { runPs } from "../acp/ports/system";
import type { LoadWarnings } from "./load";
import { LOAD_MIN_INTERVAL_MS, LOAD_STALE_MS } from "./load";

export interface AgentSessionProcess {
    agentName: string;
    /** Whether it runs a turn. */
    busy: boolean;
    /** Where the session's process trees start. */
    pids: number[];
    sessionId: string;
}

export interface HeaviestAgent {
    agent: string;
    /** Memory in MiB, or the share of all processor cores in percent. */
    amount: number;
    sessionId: string;
}

export interface HeaviestAgents {
    cpu?: HeaviestAgent;
    memory?: HeaviestAgent;
}

export interface ProcessUsage {
    /** Seconds of processor time it has used itself (`total`), or the cores it uses now (`now`). */
    cpu: number;
    /** Set where the table already says it. */
    memoryKb?: number;
    pid: number;
    ppid: number;
    /** `total` only: the seconds of the children it has waited for, theirs included. */
    reaped?: number;
    /** `total` only: when it started. With the pid it names one process, a pid being used again after it. */
    started?: number;
}

export interface ProcessReader {
    cores: number;
    /** `total`: {@link ProcessUsage.cpu} only grows, so a share needs two readings. */
    cpu: "now" | "total";
    memoryKb: (row: ProcessUsage) => Promise<number>;
    table: () => Promise<ProcessUsage[]>;
    totalMemoryKb: number;
}

/** The page gives the whole report 2 seconds, and the disk may take one of them. */
const DEADLINE_MS = 500;
/** Below these an agent is not what the computer is short of, and the warning stays general. */
const MIN_CPU_PERCENT = 10;
const MIN_MEMORY_SHARE = 0.05;
/** `USER_HZ`, the unit of the times in `/proc/<pid>/stat`. */
const TICKS_PER_SECOND = 100;
const READS_AT_ONCE = 64;
const DIGITS = /^\d+$/u;
/** The memory a process holds for itself. `VmRSS` also has the pages it shares, which would count once per process. */
const RESIDENT = /^RssAnon:\s+(\d+) kB$/mu;
const SPACES = /\s+/u;

/** A process that ended between the listing and the read has no file. */
const readOrEmpty = async (file: string): Promise<string> => {
    try {
        return await readFile(file, "utf8");
    } catch {
        return "";
    }
};

/** `use` on every item, a batch at a time: one open file per process at once would be thousands on a busy computer. */
const inBatches = async <Item, Result>(items: Item[], use: (item: Item) => Promise<Result>): Promise<Result[]> => {
    const results: Result[] = [];

    for (let from = 0; from < items.length; from += READS_AT_ONCE) {
        // eslint-disable-next-line no-await-in-loop -- the batches run one after another on purpose
        results.push(...(await Promise.all(items.slice(from, from + READS_AT_ONCE).map(async (item) => await use(item)))));
    }

    return results;
};

export const linuxProcessReader = (root = "/proc"): ProcessReader => {
    const row = async (name: string): Promise<ProcessUsage | undefined> => {
        const stat = await readOrEmpty(`${root}/${name}/stat`);
        // The name, in brackets, may itself hold spaces and brackets: the fields are those after the last one.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ppid = Number(fields[1]);
        // utime, stime, cutime, cstime
        const [utime = NaN, stime = NaN, cutime = NaN, cstime = NaN] = fields.slice(11, 15).map(Number);
        const started = Number(fields[19]);
        const cpu = (utime + stime) / TICKS_PER_SECOND;
        const reaped = (cutime + cstime) / TICKS_PER_SECOND;

        return stat === "" || !Number.isSafeInteger(ppid) || !Number.isFinite(cpu + reaped + started)
            ? undefined
            : { cpu, pid: Number(name), ppid, reaped, started };
    };

    return {
        cores: availableParallelism(),
        cpu: "total",
        memoryKb: async ({ pid }) => {
            const status = await readOrEmpty(`${root}/${String(pid)}/status`);

            return Number(RESIDENT.exec(status)?.[1] ?? 0);
        },
        table: async () => {
            const entries = await readdir(root);
            const rows = await inBatches(
                entries.filter((name) => DIGITS.test(name)),
                row,
            );

            return rows.filter((found) => found !== undefined);
        },
        totalMemoryKb: totalmem() / 1024,
    };
};

/** `ps -axo pid=,ppid=,rss=,pcpu=`: resident memory in KiB, and the percent of one core. */
export const parsePsUsage = (output: string): ProcessUsage[] =>
    output.split("\n").flatMap((line) => {
        const [pid, ppid, rss, percent] = line.trim().split(SPACES).map(Number);

        return Number.isSafeInteger(pid) && Number.isSafeInteger(ppid) && Number.isFinite(rss) && Number.isFinite(percent)
            ? [{ cpu: (percent as number) / 100, memoryKb: rss as number, pid: pid as number, ppid: ppid as number }]
            : [];
    });

const macProcessReader = (): ProcessReader => {
    return {
        cores: availableParallelism(),
        cpu: "now",
        memoryKb: async (row) => row.memoryKb ?? 0,
        table: async () => parsePsUsage(await runPs(["-axo", "pid=,ppid=,rss=,pcpu="])),
        totalMemoryKb: totalmem() / 1024,
    };
};

/** `undefined` on Windows: the warnings stay general there. */
export const systemProcessReader = (): ProcessReader | undefined => {
    if (process.platform === "linux") {
        return linuxProcessReader();
    }

    return process.platform === "darwin" ? macProcessReader() : undefined;
};

/** The session with the largest amount; none when that is below `floor`. */
const heaviest = (amounts: { amount: number; session: AgentSessionProcess }[], floor: number): HeaviestAgent | undefined => {
    const [first] = amounts.toSorted((left, right) => right.amount - left.amount);

    return first === undefined || first.amount < floor
        ? undefined
        : { agent: first.session.agentName, amount: Math.round(first.amount), sessionId: first.session.sessionId };
};

interface SessionTree {
    rows: ProcessUsage[];
    session: AgentSessionProcess;
}

const identity = ({ pid, started }: ProcessUsage): string => `${String(pid)}:${String(started)}`;

/**
 * The processor seconds a session used since the last reading, judged process by process: one that ended takes its
 * history with it, so a sum of the session's totals would fall and name somebody else.
 */
const spentSince = (rows: ProcessUsage[], before: ProcessUsage[], table: ReadonlyMap<string, ProcessUsage>, living: ReadonlySet<string>): number => {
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
            carried.set(identity(parent), (carried.get(identity(parent)) ?? 0) + ended.cpu + (ended.reaped ?? 0));
        }
    }

    let spent = 0;

    for (const row of rows) {
        // A process that was not there counts from its start.
        const earlier = table.get(identity(row));
        const own = row.cpu - (earlier?.cpu ?? 0);
        const reaped = (row.reaped ?? 0) - (earlier?.reaped ?? 0) - (carried.get(identity(row)) ?? 0);

        spent += Math.max(0, own) + Math.max(0, reaped);
    }

    return spent;
};

export const createAgentLoadSampler = (reader: ProcessReader | undefined, now: () => number = Date.now) => {
    /** The reading the next processor share is judged against, and what was answered then. */
    let baseline: { at: number; busiest?: HeaviestAgent; table: Map<string, ProcessUsage>; trees: Map<string, ProcessUsage[]> } | undefined;

    const busiestOf = (trees: SessionTree[], table: ProcessUsage[], source: ProcessReader): HeaviestAgent | undefined => {
        const running = trees.filter(({ session }) => session.busy);
        const percentOf = (cores: number): number => Math.min(100, (cores / source.cores) * 100);

        if (source.cpu === "now") {
            return heaviest(
                running.map(({ rows, session }) => {
                    return { amount: percentOf(rows.reduce((sum, row) => sum + row.cpu, 0)), session };
                }),
                MIN_CPU_PERCENT,
            );
        }

        const at = now();
        const age = baseline === undefined ? undefined : at - baseline.at;

        // Too soon after the last reading for a fair share: answer as then, if that session still runs.
        if (age !== undefined && age >= 0 && age < LOAD_MIN_INTERVAL_MS) {
            const last = baseline?.busiest;

            return running.some(({ session }) => session.sessionId === last?.sessionId) ? last : undefined;
        }

        const before = age !== undefined && age > 0 && age <= LOAD_STALE_MS ? baseline : undefined;
        const living = new Set(table.map((row) => identity(row)));
        const busiest =
            before === undefined
                ? undefined
                : heaviest(
                    running.flatMap(({ rows, session }) => {
                        const earlier = before.trees.get(session.sessionId);
                        const seconds = (at - before.at) / 1000;

                        return earlier === undefined ? [] : [{ amount: percentOf(spentSince(rows, earlier, before.table, living) / seconds), session }];
                    }),
                    MIN_CPU_PERCENT,
                );

        baseline = {
            at,
            ...(busiest !== undefined && { busiest }),
            table: new Map(table.map((row) => [identity(row), row])),
            trees: new Map(trees.map(({ rows, session }) => [session.sessionId, rows])),
        };

        return busiest;
    };

    const largestOf = async (trees: SessionTree[], source: ProcessReader): Promise<HeaviestAgent | undefined> => {
        const rows = trees.flatMap((tree) =>
            tree.rows.map((row) => {
                return { row, session: tree.session };
            }),
        );
        const sizes = await inBatches(rows, async ({ row }) => await source.memoryKb(row));
        const totals = new Map<AgentSessionProcess, number>();

        for (const [index, { session }] of rows.entries()) {
            totals.set(session, (totals.get(session) ?? 0) + (sizes[index] ?? 0));
        }

        return heaviest(
            Array.from(totals, ([session, kb]) => {
                return { amount: kb / 1024, session };
            }),
            (source.totalMemoryKb * MIN_MEMORY_SHARE) / 1024,
        );
    };

    const measure = async (sessions: AgentSessionProcess[], warnings: LoadWarnings, source: ProcessReader): Promise<HeaviestAgents> => {
        const table = await source.table();
        const byPid = new Map(table.map((row) => [row.pid, row]));
        const trees = sessions.flatMap((session) => {
            const roots = session.pids.flatMap((pid) => byPid.get(pid) ?? []);
            const found = roots.flatMap((root) => [root, ...descendantsOf(table, root.pid)]);
            // One root may stand below another (a terminal's shell under the agent): each process counts once.
            const rows = Object.values(Object.fromEntries(found.map((row) => [row.pid, row])));

            return rows.length === 0 ? [] : [{ rows, session }];
        });
        const cpu = warnings.highCpu ? busiestOf(trees, table, source) : undefined;
        const memory = warnings.lowMemory ? await largestOf(trees, source) : undefined;

        return { ...(cpu !== undefined && { cpu }), ...(memory !== undefined && { memory }) };
    };

    /** Never fails and never holds the report up: a reading that cannot be had leaves the warning general. */
    return async (sessions: AgentSessionProcess[], warnings: LoadWarnings): Promise<HeaviestAgents> => {
        if (!warnings.highCpu) {
            baseline = undefined;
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
