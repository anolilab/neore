/**
 * Measures what the coding agents use while one runs, at the pace of `pace.ts`, and keeps a week of it (`history.ts`) in one file on
 * this computer. What leaves it, and when: `remote.ts`. Reasoning: `docs/agents/desktop-usage.md`.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { ReplacedNotSyncedError, writeFileAtomic, writeFileAtomicSync } from "../../atomic-file";
import type { LoadReading, LoadWarnings } from "../load";
import type { ProcessReader } from "../load-agents";
import type { ProgramShare, Share, SlowKind, SlowTime, StoredUsage, UsageSpan } from "./history";
import { decodeUsage, encodeUsage, MAX_BYTES, UsageHistory } from "./history";
import type { LiveSession, Owned } from "./owners";
import { Owners } from "./owners";
import type { PaceState } from "./pace";
import { paceOf } from "./pace";
import type { ProcessIdentity, ProcessUsage } from "./spent";
import { identity, spentSince } from "./spent";

export interface UsageWatcherOptions {
    /** This process: its tree is the app and all it started. */
    appPid: number;
    /** The processor and memory counters of the whole computer. */
    computer: () => Pick<LoadReading, "cpu" | "memory">;
    cores: number;
    file: string;
    isOn: boolean;
    log: (message: string) => void;
    now: () => number;
    power: () => Pick<PaceState, "lowPower" | "onBattery">;
    /** `undefined` without the core's addon: nothing is measured. */
    read: ProcessReader["table"] | undefined;
    /** As `read`, but never shared or held back. */
    readNow: ProcessReader["table"] | undefined;
    sessions: () => LiveSession[];
    /** For how long the computer has been up, in milliseconds. */
    uptime: () => number;
    /** The warnings that are raised now. */
    warnings: () => LoadWarnings;
}

/** A heartbeat comes every 30 seconds, never to the millisecond. */
const HALF_A_HEARTBEAT_MS = 15_000;
const WRITE_EVERY_MS = 10 * 60_000;
const HEAVIEST_PROGRAMS = 3;

/** How long a page is taken to be open after it last asked. */
const WATCHED_FOR_MS = 15_000;
/** The pace of a page when there is no other. */
const LOOK_MS = 2000;
/** Between the two readings that a first answer needs. */
const FIRST_LOOK_MS = 1100;

export interface Reading {
    at: number;
    /** By session: {@link LiveSession.commandsEnded}. */
    commandsEnded: Map<string, number>;
    computer: Pick<LoadReading, "cpu" | "memory">;
    everyMs: number;
    owned: Owned;
    table: Map<string, ProcessUsage>;
}

export interface Compared {
    before: Reading;
    reading: Reading;
    span: UsageSpan;
}

/** Those within a Linux scope are in the figures of its root. */
export const isCounted = ({ within }: ProcessUsage): boolean => within === undefined;

/** What each program of ours used by itself since `before`. */
const programsOf = (before: Reading, reading: Reading, available: number): ProgramShare[] => {
    const usedBy = (row: ProcessUsage): Share => {
        const seconds = (row.cpu ?? 0) - (before.table.get(identity(row))?.cpu ?? 0);

        return { cpu: Math.min(1, Math.max(0, seconds) / available), memoryKb: row.memoryKb ?? 0 };
    };
    const programs = (rows: ProcessUsage[], sessionId?: string): ProgramShare[] =>
        rows.map((row) => {
            const share = usedBy(row);

            // The root of a scope has the figures of all in it: what is left without the others is its own.
            const others = rows.filter(({ within }) => within === row.pid);

            for (const other of others) {
                const { cpu, memoryKb } = usedBy(other);

                share.cpu = Math.max(0, share.cpu - cpu);
                share.memoryKb = Math.max(0, share.memoryKb - memoryKb);
            }

            return { ...share, name: row.name, ...(sessionId !== undefined && { sessionId }) };
        });

    return [...programs(reading.owned.app), ...Array.from(reading.owned.sessions, ([id, { rows }]) => programs(rows, id)).flat()];
};

const heaviest = (programs: ProgramShare[], used: (share: Share) => number): ProgramShare[] =>
    programs
        .filter((program) => used(program) > 0)
        .toSorted((left, right) => used(right) - used(left))
        .slice(0, HEAVIEST_PROGRAMS);

/**
 * The processor seconds of commands that ended since `before`, and the session they were run for. The app starts the commands of an agent
 * itself, so what they used is with the app's process once they end, whether a reading saw them or not. When the commands of more than
 * one session ended, it is not known whose it was.
 */
const endedCommands = (appPid: number, before: Reading, reading: Reading, available: number): { seconds: number; sessionId?: string } => {
    const app = reading.owned.app.find(({ pid }) => pid === appPid);
    const ended = [...reading.commandsEnded].flatMap(([id, count]) => (count > (before.commandsEnded.get(id) ?? 0) ? [id] : []));

    if (app === undefined || ended.length !== 1) {
        return { seconds: 0 };
    }

    const all = Array.from(before.table, ([, row]) => row).filter((row) => isCounted(row));
    // Only what it holds of its ended children: its own time is taken as unchanged.
    const waitedFor = { ...app, cpu: before.table.get(identity(app))?.cpu ?? 0 };

    return { ...spentSince([waitedFor], all, before.table, new Set(reading.table.keys()), available), sessionId: ended[0] };
};

const spanOf = (appPid: number, before: Reading, reading: Reading, available: number): UsageSpan => {
    const living = new Set(reading.table.keys());
    const commands = endedCommands(appPid, before, reading, available);
    const shareOf = (rows: ProcessUsage[], earlier: ProcessUsage[] = [], more = 0): Share => {
        const counted = rows.filter((row) => isCounted(row));
        const { seconds } = spentSince(
            counted,
            earlier.filter((row) => isCounted(row)),
            before.table,
            living,
            available,
        );

        return { cpu: Math.min(1, (seconds + more) / available), memoryKb: counted.reduce((sum, row) => sum + (row.memoryKb ?? 0), 0) };
    };
    const { cpu, memory } = reading.computer;
    const total = cpu.total - before.computer.cpu.total;
    const busy = cpu.busy - before.computer.cpu.busy;

    return {
        // Without what its ended children used: those are the commands of the agents.
        app: shareOf(
            reading.owned.app.map((row) => (row.pid === appPid ? { ...row, reaped: undefined } : row)),
            before.owned.app,
        ),
        cpu: total > 0 ? Math.min(1, Math.max(0, busy / total)) : 0,
        from: before.at,
        memoryKb: memory === undefined ? 0 : memory.totalKb - memory.availableKb,
        sessions: [...reading.owned.sessions]
            .filter(([, { isLeft, rows }]) => !isLeft || rows.some((row) => !row.hasEnded))
            .map(([id, { isLeft, rows }]) => {
                return { id, isLeft, ...shareOf(rows, before.owned.sessions.get(id)?.rows, id === commands.sessionId ? commands.seconds : 0) };
            }),
        to: reading.at,
    };
};

export class UsageWatcher {
    /** Whether the last reading failed: said once, not each time. */
    #hasFailed = false;

    #isLocked = false;

    #isOn: boolean;

    /** The file is there and could not be read. */
    #isUnread = false;

    #isWatched = false;

    /** Read from the file when first needed: not while the app starts. */
    #kept: { history: UsageHistory; owners: Owners } | undefined;

    #last: Reading | undefined;

    /** The newest span with the readings it lies between, for a page. */
    #latest: Compared | undefined;

    #lookedAt: ReturnType<typeof setTimeout> | undefined;

    readonly #options: UsageWatcherOptions;

    /** Counts up when what is measured is thrown away, so that a reading under way is too. */
    #run = 0;

    #taking: Promise<void> | undefined;

    #timer: ReturnType<typeof setTimeout> | undefined;

    #warnedSince: number | undefined;

    #writing: Promise<void> = Promise.resolve();

    #writtenAt: number;

    public constructor(options: UsageWatcherOptions) {
        this.#options = options;
        this.#isOn = options.isOn;
        this.#writtenAt = options.now();
    }

    public get history(): Pick<UsageHistory, "slow" | "spans"> {
        return this.#keep().history;
    }

    /** Resolves once what was to be written or deleted so far is; tests only. */
    public get written(): Promise<void> {
        return this.#writing;
    }

    /** The page's heartbeat, right after the warnings were judged. Never fails: a report waits for it. */
    public async beat(): Promise<void> {
        try {
            await this.#beat();
        } catch (error) {
            this.#say(error);
        }
    }

    /**
     * The newest figures, for a page that asks again while it can be seen: measuring stays fast until {@link WATCHED_FOR_MS} after the last
     * ask. Throws when the system cannot be read.
     */
    public async look(): Promise<Compared> {
        clearTimeout(this.#lookedAt);
        this.#lookedAt = setTimeout(() => {
            this.setWatched(false);
        }, WATCHED_FOR_MS);
        this.#lookedAt.unref();

        if (!this.#isWatched) {
            this.setWatched(true);
        }

        // Behind a locked screen nothing has a pace, and whoever asks is answered all the same.
        const { everyMs = LOOK_MS } = this.#pace();

        if (!this.#isFresh(everyMs)) {
            await this.#take(everyMs);
        }

        if (!this.#isFresh(everyMs) && !this.#hasFailed) {
            await new Promise((resolve) => {
                setTimeout(resolve, FIRST_LOOK_MS);
            });
            await this.#take(everyMs);
        }

        if (this.#latest === undefined || this.#hasFailed) {
            throw new Error("what the programs use could not be read");
        }

        return this.#latest;
    }

    /**
     * What ended sessions left running, by session, as the system says now: for a Stop, which must not go by what a page last saw. It takes
     * a reading of its own, however long that is: a slow computer is where a Stop is needed, and there the shared one is held back.
     */
    public async leftovers(): Promise<Map<string, ProcessIdentity[]>> {
        const { readNow } = this.#options;

        if (readNow === undefined) {
            return new Map();
        }

        const { owners } = this.#keep();
        const table = await readNow(...owners.request(this.#options.sessions()));
        // The sessions of after the reading: one that began again meanwhile has left nothing.
        const owned = owners.look(table, this.#options.sessions());
        const left = [...owned.sessions].filter(([, { isLeft }]) => isLeft);

        return new Map(left.map(([id, { rows }]) => [id, rows.filter((row) => !row.hasEnded)]));
    }

    /** A page that shows the figures can be seen, or no longer. */
    public setWatched(isWatched: boolean): void {
        this.#isWatched = isWatched;
        this.#schedule(isWatched);
    }

    public setLocked(isLocked: boolean): void {
        this.#isLocked = isLocked;
        this.#schedule();
    }

    /** The computer sleeps or woke: the time between is not to be measured. */
    public slept(): void {
        this.#pause();
        this.#schedule();
    }

    public setOn(isOn: boolean): void {
        this.#isOn = isOn;

        if (isOn) {
            this.#schedule();
        } else {
            this.forget();
        }
    }

    /** Forgets everything, on the disk too: switched off, or another pairing. */
    public forget(): void {
        this.#run += 1;
        this.#last = undefined;
        this.#latest = undefined;
        this.#kept = this.#fresh();
        this.#isUnread = false;
        this.#schedule();
        this.#delete();
    }

    /** The app quits, where nothing can be awaited. */
    public close(): void {
        clearTimeout(this.#timer);
        clearTimeout(this.#lookedAt);

        // A reading or a write that is still to come is not waited for.
        this.#run += 1;

        if (!this.#isOn || this.#isUnread || this.#kept === undefined) {
            return;
        }

        this.#kept.history.mark(new Map(), this.#last?.at ?? this.#options.now());
        this.#last = undefined;

        try {
            writeFileAtomicSync(this.#options.file, this.#encode(), { mode: 0o600 });
        } catch (error) {
            this.#say(error);
        }
    }

    async #beat(): Promise<void> {
        const { everyMs, hasTimer } = this.#pace();

        if (everyMs === undefined) {
            this.#pause();
        } else if (!this.#isWithin(hasTimer ? everyMs : everyMs - HALF_A_HEARTBEAT_MS)) {
            await this.#take(everyMs);
        }

        this.#schedule();
    }

    #boot(): number {
        return this.#options.now() - this.#options.uptime();
    }

    #fresh(stored?: StoredUsage): { history: UsageHistory; owners: Owners } {
        return { history: new UsageHistory(stored), owners: new Owners(this.#options.appPid, stored?.seen) };
    }

    #keep(): { history: UsageHistory; owners: Owners } {
        if (this.#kept === undefined) {
            let text = "";

            try {
                text = this.#isOn ? readFileSync(this.#options.file, "utf8") : "";
            } catch (error) {
                // None yet, or one that cannot be read now. That one may be whole: nothing is written over it until the next start reads it again.
                this.#isUnread = (error as NodeJS.ErrnoException).code !== "ENOENT";

                if (this.#isUnread) {
                    this.#say(error);
                }
            }

            this.#kept = this.#fresh(decodeUsage(text, this.#boot()));
            this.#kept.history.tidy(this.#options.now());
        }

        return this.#kept;
    }

    /** Whether the last reading is younger than `ms`. A clock set back makes it no younger. */
    #isWithin(ms: number): boolean {
        const age = this.#last === undefined ? -1 : this.#options.now() - this.#last.at;

        return age >= 0 && age < ms;
    }

    /** Whether the newest span ended no longer ago than two of the pace's steps, and is no longer than one of them. */
    #isFresh(everyMs: number): boolean {
        const { before, reading } = this.#latest ?? {};

        return before !== undefined && reading !== undefined && this.#isWithin(2 * everyMs) && reading === this.#last && reading.at - before.at <= 2 * everyMs;
    }

    #pace(): ReturnType<typeof paceOf> {
        // With the week switched off there are still the figures of now, for a page that shows them.
        if (this.#options.read === undefined || !(this.#isOn || this.#isWatched)) {
            return { everyMs: undefined, hasTimer: false };
        }

        const now = this.#options.now();
        const { highCpu, lowMemory } = this.#options.warnings();

        this.#warnedSince = highCpu || lowMemory ? Math.min(this.#warnedSince ?? now, now) : undefined;

        return paceOf({
            ...this.#options.power(),
            hasAgents: this.#options.sessions().length > 0,
            isWatched: this.#isWatched,
            locked: this.#isLocked,
            ...(this.#warnedSince !== undefined && { warnedForMs: now - this.#warnedSince }),
        });
    }

    /** Starts or stops the timer the pace asks for. */
    #schedule(isDue = false): void {
        clearTimeout(this.#timer);
        this.#timer = undefined;

        const { everyMs, hasTimer } = this.#pace();

        if (everyMs === undefined || !hasTimer) {
            return;
        }

        const step = async (): Promise<void> => {
            await this.#take(everyMs);
            this.#schedule();
        };

        // `#take` says what failed and never throws.
        this.#timer = setTimeout(
            () => {
                void step();
            },
            isDue ? 0 : everyMs,
        );
        this.#timer.unref();
    }

    /** Nothing is measured from here on: the next reading begins anew, and what is slow is over as far as anybody knows. */
    #pause(): void {
        if (this.#last !== undefined && this.#keep().history.mark(new Map(), this.#last.at)) {
            this.#write();
        }

        this.#last = undefined;
    }

    async #take(everyMs: number): Promise<void> {
        this.#taking ??= (async () => {
            try {
                await this.#measure(everyMs);
                this.#hasFailed = false;
            } catch (error) {
                // The next reading spans the time of this one: the counters went on.
                if (!this.#hasFailed) {
                    this.#say(error);
                }

                this.#hasFailed = true;
            } finally {
                this.#taking = undefined;
            }
        })();

        await this.#taking;
    }

    async #measure(everyMs: number): Promise<void> {
        const { computer: readComputer, now, read, sessions: readSessions } = this.#options;

        if (read === undefined) {
            return;
        }

        const run = this.#run;
        const { history, owners } = this.#keep();
        const sessions = readSessions();
        const [roots, known, groups] = owners.request(sessions);
        const table = await read(roots, known, groups, this.#isWatched);

        if (run !== this.#run) {
            return;
        }

        const reading: Reading = {
            at: now(),
            commandsEnded: new Map(sessions.map(({ commandsEnded, sessionId }) => [sessionId, commandsEnded])),
            computer: readComputer(),
            everyMs,
            owned: owners.assign(table, sessions),
            table: new Map(table.map((row) => [identity(row), row])),
        };
        const before = this.#last;
        const elapsed = before === undefined ? 0 : reading.at - before.at;

        // After a longer gap than the pace has (a sleep nobody told of, no heartbeat) or a clock set back, this is a first reading.
        if (before === undefined || elapsed <= 0 || elapsed > 2 * Math.max(everyMs, before.everyMs)) {
            this.#pause();
            this.#last = reading;

            return;
        }

        this.#last = reading;

        const available = (elapsed / 1000) * this.#options.cores;
        const span = spanOf(this.#options.appPid, before, reading, available);

        this.#latest = { before, reading, span };

        if (!this.#isOn) {
            return;
        }

        const { highCpu, lowMemory } = this.#options.warnings();
        const short = new Map<SlowKind, SlowTime["worst"]>();

        if (highCpu || lowMemory) {
            const programs = programsOf(before, reading, available);

            if (highCpu) {
                short.set("cpu", { ...span, programs: heaviest(programs, ({ cpu }) => cpu) });
            }

            if (lowMemory) {
                short.set("memory", { ...span, programs: heaviest(programs, ({ memoryKb }) => memoryKb) });
            }
        }

        history.add(span);

        const sinceWrite = reading.at - this.#writtenAt;

        if (history.mark(short, reading.at) || sinceWrite >= WRITE_EVERY_MS || sinceWrite < 0) {
            this.#write();
        }
    }

    #encode(): string {
        const { history, owners } = this.#keep();

        history.tidy(this.#options.now());

        for (;;) {
            const text = encodeUsage({ seen: owners.seen, slow: history.slow, spans: history.spans }, this.#boot());

            if (Buffer.byteLength(text) <= MAX_BYTES || history.spans.length + history.slow.length === 0) {
                return text;
            }

            history.shorten();
        }
    }

    #write(): void {
        if (!this.#isOn || this.#isUnread) {
            return;
        }

        this.#writtenAt = this.#options.now();

        const run = this.#run;

        this.#queue(async () => {
            if (run === this.#run) {
                await writeFileAtomic(this.#options.file, this.#encode(), { mode: 0o600 });
            }
        });
    }

    /** After a write that is under way, which would bring the file back. With what a write that a crash cut off left beside it. */
    #delete(): void {
        this.#queue(async () => {
            const { base, dir } = path.parse(this.#options.file);

            for (const name of readdirSync(dir)) {
                if (name === base || (name.startsWith(`${base}.`) && name.endsWith(".tmp"))) {
                    rmSync(path.join(dir, name), { force: true });
                }
            }
        });
    }

    #queue(step: () => Promise<void>): void {
        const before = this.#writing;

        this.#writing = (async () => {
            await before;

            try {
                await step();
            } catch (error) {
                this.#say(error);
            }
        })();
    }

    /** Figures only: a full disk or a slow computer must not fail anything else. */
    #say(error: unknown): void {
        if (!(error instanceof ReplacedNotSyncedError)) {
            this.#options.log(`[neore-desktop] ${path.basename(this.#options.file)}: ${(error as Error).message}`);
        }
    }
}
