/**
 * Which running coding agent session uses the most memory, and which the most processor, while this computer raises
 * that warning. Per agent, its session id, its name and one number leave this module: no path, process name, command
 * line or argument is read.
 *
 * A session is its agent's process, the shells of the commands the app runs for it in terminals (which are no children
 * of the agent) and everything below them.
 */
import { readdir, readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";

import { descendantsOf } from "../acp/ports/process-table";
import { runPs } from "../acp/ports/system";
import type { LoadWarnings } from "./load";
import { LOAD_MIN_INTERVAL_MS, LOAD_STALE_MS } from "./load";

export interface AgentSessionProcess {
    agentName: string;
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
    /** Seconds of processor time used by it and the children it waited for (`total`), or the cores it uses now (`now`). */
    cpu: number;
    /** Set where the table already says it. */
    memoryKb?: number;
    pid: number;
    ppid: number;
}

export interface ProcessReader {
    cores: number;
    /** `total`: {@link ProcessUsage.cpu} only grows, so a share needs two readings. */
    cpu: "now" | "total";
    memoryKb: (row: ProcessUsage) => Promise<number>;
    table: () => Promise<ProcessUsage[]>;
}

/** The page gives the whole report 2 seconds, and the disk may take one of them. */
const DEADLINE_MS = 500;
/** `USER_HZ`, the unit of the times in `/proc/<pid>/stat`. */
const TICKS_PER_SECOND = 100;
const READS_AT_ONCE = 64;
const DIGITS = /^\d+$/u;
const RESIDENT = /^VmRSS:\s+(\d+) kB$/mu;
const SPACES = /\s+/u;

/** A process that ended between the listing and the read has no file. */
const readOrEmpty = async (file: string): Promise<string> => {
    try {
        return await readFile(file, "utf8");
    } catch {
        return "";
    }
};

export const linuxProcessReader = (root = "/proc"): ProcessReader => {
    const row = async (name: string): Promise<ProcessUsage | undefined> => {
        const stat = await readOrEmpty(`${root}/${name}/stat`);
        // The name, in brackets, may itself hold spaces and brackets: the fields are those after the last one.
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const ppid = Number(fields[1]);
        // utime, stime, cutime, cstime
        const ticks = fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0);

        return stat === "" || !Number.isSafeInteger(ppid) || !Number.isFinite(ticks) ? undefined : { cpu: ticks / TICKS_PER_SECOND, pid: Number(name), ppid };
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
            const names = entries.filter((name) => DIGITS.test(name));
            const rows: ProcessUsage[] = [];

            for (let from = 0; from < names.length; from += READS_AT_ONCE) {
                // In batches: one open file per process at once would be thousands on a busy computer.
                // eslint-disable-next-line no-await-in-loop -- the batches run one after another on purpose
                const batch = await Promise.all(names.slice(from, from + READS_AT_ONCE).map(async (name) => await row(name)));

                rows.push(...batch.filter((found) => found !== undefined));
            }

            return rows;
        },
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

export const macProcessReader = (ps: () => Promise<string> = async () => await runPs(["-axo", "pid=,ppid=,rss=,pcpu="])): ProcessReader => {
    return {
        cores: availableParallelism(),
        cpu: "now",
        memoryKb: async (row) => row.memoryKb ?? 0,
        table: async () => parsePsUsage(await ps()),
    };
};

/** `undefined` on Windows: the warnings stay general there. */
export const systemProcessReader = (platform: NodeJS.Platform = process.platform): ProcessReader | undefined => {
    if (platform === "linux") {
        return linuxProcessReader();
    }

    return platform === "darwin" ? macProcessReader() : undefined;
};

/** The session with the largest amount; none when every amount rounds to nothing. */
const heaviest = (amounts: { amount: number; session: AgentSessionProcess }[]): HeaviestAgent | undefined => {
    const [first] = amounts.toSorted((left, right) => right.amount - left.amount);
    const amount = Math.round(first?.amount ?? 0);

    return first === undefined || amount <= 0 ? undefined : { agent: first.session.agentName, amount, sessionId: first.session.sessionId };
};

export const createAgentLoadSampler = (reader: ProcessReader | undefined, now: () => number = Date.now) => {
    /** The processor time of each session at the last reading it is judged against, and what was answered then. */
    let baseline: { at: number; busiest?: HeaviestAgent; seconds: Map<string, number> } | undefined;

    const busiestOf = (trees: { rows: ProcessUsage[]; session: AgentSessionProcess }[], source: ProcessReader): HeaviestAgent | undefined => {
        const totals = trees.map(({ rows, session }) => {
            return { session, total: rows.reduce((sum, row) => sum + row.cpu, 0) };
        });
        const percentOf = (cores: number): number => Math.min(100, (cores / source.cores) * 100);

        if (source.cpu === "now") {
            return heaviest(
                totals.map(({ session, total }) => {
                    return { amount: percentOf(total), session };
                }),
            );
        }

        const at = now();
        const age = baseline === undefined ? undefined : at - baseline.at;

        // Too soon after the last reading for a fair share: answer as then, if that session still runs.
        if (age !== undefined && age >= 0 && age < LOAD_MIN_INTERVAL_MS) {
            const last = baseline?.busiest;

            return trees.some(({ session }) => session.sessionId === last?.sessionId) ? last : undefined;
        }

        const before = age !== undefined && age > 0 && age <= LOAD_STALE_MS ? baseline : undefined;
        const busiest =
            before === undefined
                ? undefined
                : heaviest(
                    totals.flatMap(({ session, total }) => {
                        const earlier = before.seconds.get(session.sessionId);

                        return earlier === undefined ? [] : [{ amount: percentOf((total - earlier) / ((at - before.at) / 1000)), session }];
                    }),
                );

        baseline = { at, ...(busiest !== undefined && { busiest }), seconds: new Map(totals.map(({ session, total }) => [session.sessionId, total])) };

        return busiest;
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
        const cpu = warnings.highCpu ? busiestOf(trees, source) : undefined;
        const memory = warnings.lowMemory
            ? heaviest(
                  await Promise.all(
                      trees.map(async ({ rows, session }) => {
                          const sizes = await Promise.all(rows.map(async (row) => await source.memoryKb(row)));

                          return { amount: sizes.reduce((sum, size) => sum + size, 0) / 1024, session };
                      }),
                  ),
              )
            : undefined;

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
