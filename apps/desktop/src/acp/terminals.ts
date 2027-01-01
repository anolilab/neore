/**
 * A coding agent's terminals (ACP `terminal/*`), served by the main process and run by the Rust core in the `shell_run`
 * sandbox (`device-core/src/acp_terminal.rs`): the shared folders are the only writable place, the network tier is
 * `shell_run`'s, and where there is no sandbox nothing runs. Each `terminal/create` is a once-only permission request
 * the person answers in this computer's window (never "always", never in a batch, never allowed from another device).
 *
 * A session owns its terminals: an id names one only in the session that made it, at most
 * {@link MAX_SESSION_TERMINALS} are open at once, and every one is killed when the turn is cancelled and released when
 * the session ends. Only sessions whose folder is on this computer advertise the capability: a server's agent would
 * otherwise run its commands here.
 */
import { randomUUID } from "node:crypto";

import { isRecord } from "./child-updates";
import { INVALID_PARAMS, RpcError } from "./rpc-error";

/** Terminals one session may have open (made and not released) at once. */
export const MAX_SESSION_TERMINALS = 4;

/**
 * The longest line the person is shown, in UTF-8 bytes: the core cuts a request's command at this
 * (`acp_permission.rs`, `MAX_TEXT * 4`), and a command allowed must be one the person read whole.
 */
const MAX_SHOWN_BYTES = 4000;

/**
 * Text a reader cannot see as it runs. A line break and a tab are how a command reads (a heredoc, an aligned argument), so they pass;
 * a carriage return, every other control character, every format character and a line or paragraph separator are refused.
 */
const INVISIBLE = /[\p{Cf}\u{2028}\u{2029}]|(?![\n\t])\p{Cc}/u;
/** Ended terminals whose results a session keeps after their release, for the tool rows that show them. */
const KEPT_RESULTS = 16;
const MAX_ENV = 64;
const ENV_NAME = /^[A-Z_a-z]\w{0,127}$/u;
/** The names Neore keeps for itself, and NODE_OPTIONS, case-insensitively (the core's list, in `agent_env.rs`). */
const RESERVED_ENV = /^(?:NEORE_|ELECTRON_|NODE_OPTIONS$)/iu;
const MAX_ENV_VALUE_BYTES = 8 * 1024;
const BACKTICKED = /^`([\s\S]*)`$/u;
/** A word the shell reads back unchanged without quotes. */
const PLAIN_WORD = /^[\w%+,./:=@-]+$/u;

/** How a terminal's command ended, as the core and ACP say it. */
export interface TerminalExitStatus {
    exitCode: number | null;
    signal: string | null;
}

export interface TerminalOutput {
    exitStatus: TerminalExitStatus | null;
    output: string;
    truncated: boolean;
}

/** What a session asks the core to start, once the person allowed it. */
export interface TerminalStart {
    agentKey: string;
    cwd?: string;
    env: [string, string][];
    folder: string;
    line: string;
    outputByteLimit?: number;
}

/** The core's terminals, as a session uses them (`coreTerminals`). */
export interface TerminalHost {
    /** Whether a terminal could start in `folder` here; the capability is offered only when it could. */
    available: (folder: string) => boolean;
    kill: (handle: number) => void;
    output: (handle: number) => TerminalOutput;
    /** The pid of the command's shell while it runs. */
    pid: (handle: number) => number | undefined;
    release: (handle: number) => void;
    start: (request: TerminalStart) => Promise<number>;
    wait: (handle: number) => Promise<TerminalExitStatus>;
}

/** The core's `acpTerminal*` methods. */
export interface TerminalCore {
    acpTerminalAvailable: (folder: string) => boolean;
    acpTerminalKill: (handle: number) => void;
    acpTerminalOutput: (handle: number) => string;
    acpTerminalPid: (handle: number) => null | number | undefined;
    acpTerminalRelease: (handle: number) => void;
    acpTerminalStart: (request: string) => Promise<number>;
    acpTerminalWait: (handle: number) => Promise<string>;
}

const exitOf = (value: unknown): TerminalExitStatus => {
    const fields = isRecord(value) ? value : {};

    return {
        exitCode: typeof fields.exitCode === "number" ? fields.exitCode : null,
        signal: typeof fields.signal === "string" ? fields.signal : null,
    };
};

export const coreTerminals = (core: TerminalCore): TerminalHost => {
    return {
        available: (folder) => core.acpTerminalAvailable(folder),
        kill: (handle) => core.acpTerminalKill(handle),
        output: (handle) => {
            const parsed: unknown = JSON.parse(core.acpTerminalOutput(handle));
            const fields = isRecord(parsed) ? parsed : {};

            return {
                exitStatus: isRecord(fields.exitStatus) ? exitOf(fields.exitStatus) : null,
                output: typeof fields.output === "string" ? fields.output : "",
                truncated: fields.truncated === true,
            };
        },
        pid: (handle) => {
            try {
                return core.acpTerminalPid(handle) ?? undefined;
            } catch {
                // The core forgot the terminal meanwhile: one tree less to read, never a failed load report.
                return undefined;
            }
        },
        release: (handle) => core.acpTerminalRelease(handle),
        start: async (request) => await core.acpTerminalStart(JSON.stringify(request)),
        wait: async (handle) => exitOf(JSON.parse(await core.acpTerminalWait(handle))),
    };
};

/** A word as the shell reads it back unchanged: bare when it is plainly safe, else in single quotes. */
export const shellQuote = (word: string): string => (PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`);

/**
 * The line the shell runs: the agent's `command` as it sent it (agents often send a whole shell line there) and each
 * argument quoted after it. Exactly this is what the person is asked about.
 */
export const terminalLine = (command: string, args: ReadonlyArray<string>): string => [command, ...args.map((argument) => shellQuote(argument))].join(" ");

/**
 * The line as the person is shown it. The variables are set for the whole run, not for the first command in the line, so they
 * are shown as `env` sets them for the shell that runs the line: they reach every command in it.
 */
export const shownLine = (line: string, env: ReadonlyArray<[string, string]>): string =>
    env.length === 0 ? line : ["env", ...env.map(([name, value]) => `${name}=${shellQuote(value)}`), "sh", "-c", shellQuote(line)].join(" ");

/** The variables a `terminal/create` sets, checked. Throws `INVALID_PARAMS` for one the shell could not take as named. */
const envOf = (env: unknown): [string, string][] => {
    if (env === undefined || env === null) {
        return [];
    }

    if (!Array.isArray(env) || env.length > MAX_ENV) {
        throw new RpcError(INVALID_PARAMS, "invalid environment");
    }

    return (env as unknown[]).map((entry) => {
        if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.value !== "string" || !ENV_NAME.test(entry.name) || entry.value.includes("\0")) {
            throw new RpcError(INVALID_PARAMS, "invalid environment variable");
        }

        // What the core refuses after the approval (`validate_env_var`): refused here, so the person is never asked to approve a
        // command that cannot start. Reserved names are Neore's and Electron's, and NODE_OPTIONS loads code; the value is bounded.
        if (RESERVED_ENV.test(entry.name) || Buffer.byteLength(entry.value) > MAX_ENV_VALUE_BYTES) {
            throw new RpcError(INVALID_PARAMS, "invalid environment variable");
        }

        return [entry.name, entry.value];
    });
};

/** A `terminal/create` request, checked: what to run, where, and with which variables. Throws `INVALID_PARAMS` otherwise. */
export const createRequestOf = (
    params: Record<string, unknown>,
): { cwd?: string; env: [string, string][]; line: string; outputByteLimit?: number; shown: string } => {
    const { args, command, cwd, env, outputByteLimit } = params;

    if (typeof command !== "string" || command.trim() === "") {
        throw new RpcError(INVALID_PARAMS, "a terminal needs a command");
    }

    if (args !== undefined && args !== null && (!Array.isArray(args) || args.some((argument) => typeof argument !== "string"))) {
        throw new RpcError(INVALID_PARAMS, "arguments are strings");
    }

    if (cwd !== undefined && cwd !== null && (typeof cwd !== "string" || !cwd.startsWith("/"))) {
        throw new RpcError(INVALID_PARAMS, "the working folder is an absolute path");
    }

    // A limit that is not a positive whole number is refused, not dropped: dropping it would approve the command under the default cap.
    if (outputByteLimit !== undefined && outputByteLimit !== null && !(Number.isSafeInteger(outputByteLimit) && (outputByteLimit as number) > 0)) {
        throw new RpcError(INVALID_PARAMS, "the output limit is a positive whole number of bytes");
    }

    const variables = envOf(env);

    // Only leading whitespace goes: a trailing space after a backslash is part of the shell argument it ends.
    const line = terminalLine(command.trimStart(), (args as string[] | null | undefined) ?? []);

    const shown = shownLine(line, variables);

    if (Buffer.byteLength(shown) > MAX_SHOWN_BYTES || line.includes("\0")) {
        throw new RpcError(INVALID_PARAMS, "the command is too long");
    }

    // The person approves the shown text, so it must read as the bytes that run: a control or invisible character (a bidi override,
    // a zero-width joiner, a line separator) would let the approval window show something other than the command.
    if (INVISIBLE.test(shown) || (typeof cwd === "string" && INVISIBLE.test(cwd))) {
        throw new RpcError(INVALID_PARAMS, "the command has control or invisible characters");
    }

    return {
        env: variables,
        line,
        shown,
        ...(typeof cwd === "string" && { cwd }),
        ...(typeof outputByteLimit === "number" && { outputByteLimit }),
    };
};

/**
 * Whether a terminal holds one of a session's slots: until the agent releases it, or, once a cancel has ended its command, not at all
 * (the cancel's result is kept for the agent to read, but it no longer takes a slot).
 */
const holdsSlot = (terminal: OpenTerminal): boolean => !terminal.released && (!terminal.cancelled || terminal.ended === undefined);

/** Whether a terminal's result is kept only for the rows that show it: the agent released it, or a cancel ended it and freed its handle. */
const retired = (terminal: OpenTerminal): boolean => terminal.released || (terminal.cancelled === true && terminal.freed);

interface OpenTerminal {
    /** Killed because its turn was cancelled: once it has ended and its result is kept, nothing else needs its slot. */
    cancelled?: boolean;
    /** Set once the command ended: what it printed (raw) and how it ended, for the tool row that shows it. */
    ended?: { exit: TerminalExitStatus; output: string; truncated: boolean };
    /** How the command ended. The one core wait for this terminal: every `terminal/wait_for_exit` shares it. */
    exited: Promise<TerminalExitStatus>;
    /** The core's handle is released: the core forgets it, so its output can no longer be read. */
    freed: boolean;
    handle: number;
    /** The line the shell ran, unless variables were set for it, which a title does not show. */
    line: string | undefined;
    /** What the running command had printed when the agent last read its output, for the tool row that shows it. */
    printed?: { output: string; truncated: boolean };
    released: boolean;
    /** Settles once the command's result is recorded and its tool rows are told; set when the terminal is opened. */
    reported?: Promise<void>;
    /** The turn that started the command: a cancel of that turn stops it, and no other turn's. */
    turnId: string | undefined;
}

/** One session's terminals. Ids are minted here, never the core's handles, so an agent can name only its own. */
export class SessionTerminals {
    private readonly open = new Map<string, OpenTerminal>();

    /** Starts asked of the core and not answered yet: they hold a slot, and the session ending must catch them. */
    private starting = 0;

    /** Commands the core has started, however soon they ended. */
    private started = 0;

    private closed = false;

    public constructor(
        private readonly host: TerminalHost,
        /** Told when a terminal's command ended, so the tool calls that show it are reported again. */
        private readonly ended: (terminalId: string) => void,
    ) {}

    /** Whether a command this session's agent started is still running, or is being started. */
    public get running(): boolean {
        return this.runningCount > 0;
    }

    /** How many commands are running now or being started: one that exited or was released is not one, though its terminal may still hold a slot. */
    public get runningCount(): number {
        let count = this.starting;

        for (const terminal of this.open.values()) {
            if (!terminal.released && terminal.ended === undefined) {
                count += 1;
            }
        }

        return count;
    }

    /**
     * The shells of the commands that still run, which are no children of the agent, and how many commands no longer do:
     * what an ended one used is in no process any more.
     */
    public processTrees(): { commandsEnded: number; pids: number[] } {
        const pids: number[] = [];

        for (const terminal of this.open.values()) {
            const pid = terminal.freed || terminal.ended !== undefined ? undefined : this.host.pid(terminal.handle);

            if (pid !== undefined) {
                pids.push(pid);
            }
        }

        return { commandsEnded: this.started - pids.length, pids };
    }

    /** Terminals made and not yet released. */
    public get live(): number {
        let count = this.starting;

        for (const terminal of this.open.values()) {
            if (holdsSlot(terminal)) {
                count += 1;
            }
        }

        return count;
    }

    /** Starts one terminal the person allowed, and returns its id at once. */
    public async create(request: TerminalStart, turnId?: string): Promise<string> {
        if (this.live >= MAX_SESSION_TERMINALS) {
            throw new Error(`at most ${String(MAX_SESSION_TERMINALS)} terminals at once; release one first`);
        }

        if (this.closed) {
            throw new Error("the session ended");
        }

        // The slot is held while the core starts the command, so concurrent creates cannot pass the limit together.
        this.starting += 1;

        let handle: number;

        try {
            handle = await this.host.start(request);
        } finally {
            this.starting -= 1;
        }

        this.started += 1;

        if (this.closed) {
            // The session (or the turn) ended while the command was starting: nothing may be left running.
            try {
                this.host.release(handle);
            } catch {
                // The core forgot it already.
            }

            throw new Error("the session ended");
        }

        const terminalId = `term_${randomUUID()}`;
        const line = request.env.length === 0 ? request.line.trim() : undefined;
        const terminal: OpenTerminal = { exited: this.host.wait(handle), freed: false, handle, line, released: false, turnId };

        this.open.set(terminalId, terminal);
        terminal.reported = this.watch(terminalId, terminal);

        return terminalId;
    }

    /** What the command printed and, once it ended, how. */
    public output(terminalId: string): TerminalOutput {
        const terminal = this.require(terminalId);

        if (terminal.released) {
            throw new RpcError(INVALID_PARAMS, "that terminal was released");
        }

        // A cancelled command's handle is freed once its result is kept: the result is what the agent reads until it releases the terminal.
        if (terminal.freed && terminal.ended !== undefined) {
            return { exitStatus: terminal.ended.exit, output: terminal.ended.output, truncated: terminal.ended.truncated };
        }

        const read = this.host.output(terminal.handle);

        terminal.printed = { output: read.output, truncated: read.truncated };

        return read;
    }

    /** How the command ended, once it has. Asking again does not start another wait in the core: each one holds a thread there. */
    public async waitForExit(terminalId: string): Promise<TerminalExitStatus> {
        return await this.require(terminalId).exited;
    }

    public kill(terminalId: string): void {
        const terminal = this.require(terminalId);

        // A command that has ended, and whose handle is freed, has nothing left to kill.
        if (!terminal.released && !terminal.freed) {
            this.host.kill(terminal.handle);
        }
    }

    /**
     * Kills the command if it still runs and frees the terminal. Its result stays for the tool row. A command that is still
     * running keeps its core handle until it has exited and its output is read, so what it printed is not lost.
     */
    public release(terminalId: string): void {
        const terminal = this.require(terminalId);

        if (!terminal.released) {
            terminal.released = true;

            if (terminal.ended === undefined) {
                try {
                    this.host.kill(terminal.handle);
                } catch {
                    // The core forgot it already (it was stopped); its watcher is gone with it, and nothing is left to end.
                }
            } else {
                this.freeHandle(terminal);
            }
        }

        this.prune();
    }

    /**
     * Whether a call's title is the line its terminal ran. The title is the agent's own text and the exit code the terminal's: a call titled
     * `pnpm test` may have run `pnpm test | tail`. Backticks around a title are not part of it.
     */
    public ranTitle(terminalId: string, title: string): boolean {
        const line = this.open.get(terminalId)?.line;

        return line !== undefined && title.trim().replace(BACKTICKED, "$1").trim() === line;
    }

    /** How a terminal the session made ended, and what it printed; undefined while it runs or for an id it never made. */
    public result(terminalId: string): OpenTerminal["ended"] {
        return this.open.get(terminalId)?.ended;
    }

    /** What a terminal printed: its result once it ended, else what the agent last read while it ran. */
    public printed(terminalId: string): { output: string; truncated: boolean } | undefined {
        const terminal = this.open.get(terminalId);

        return terminal?.ended ?? terminal?.printed;
    }

    /** The command goes on in another turn (`session.ts#adoptOpenCalls`), so a cancel of that one ends it. */
    public moveToTurn(terminalId: string, turnId: string): void {
        const terminal = this.open.get(terminalId);

        if (terminal !== undefined) {
            terminal.turnId = turnId;
        }
    }

    /** The turn was cancelled: the commands that turn started and are still running are killed, and no other turn's. */
    public killTurn(turnId: string): void {
        for (const terminal of this.open.values()) {
            if (terminal.released || terminal.ended !== undefined || terminal.turnId !== turnId) {
                continue;
            }

            terminal.cancelled = true;

            try {
                this.host.kill(terminal.handle);
            } catch {
                // The core forgot it already (it was stopped): nothing is left to end, and the rest of the cancel must still run.
            }
        }
    }

    /**
     * Resolves once the commands the turn's cancel killed have recorded how they ended and told their rows, or after `limitMs`,
     * whichever comes first. The turn is sealed after this, so a killed command's last output still reaches it.
     */
    public async settleKilled(turnId: string, limitMs: number): Promise<void> {
        const reports: Promise<void>[] = [];

        for (const terminal of this.open.values()) {
            if (
                (terminal.cancelled === true || terminal.released === true) &&
                terminal.turnId === turnId &&
                terminal.ended === undefined &&
                terminal.reported !== undefined
            ) {
                reports.push(terminal.reported);
            }
        }

        if (reports.length === 0) {
            return;
        }

        let timer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
            Promise.all(reports),
            new Promise((resolve) => {
                timer = setTimeout(resolve, limitMs);
            }),
        ]);
        clearTimeout(timer);
    }

    /**
     * The session ended: every terminal is killed and freed, and its results are forgotten. A command that is still starting is
     * freed when its start answers; one that ends later finds nothing here to record its output in.
     */
    public releaseAll(): void {
        this.closed = true;

        for (const terminal of this.open.values()) {
            terminal.released = true;
            this.freeHandle(terminal);
        }

        this.open.clear();
    }

    /** Releases the core's handle once, ending the command if it still runs. */
    private freeHandle(terminal: OpenTerminal): void {
        if (terminal.freed) {
            return;
        }

        // eslint-disable-next-line no-param-reassign -- the terminal is this session's own record, and freeing it is what changes it
        terminal.freed = true;

        try {
            this.host.release(terminal.handle);
        } catch {
            // The core forgot it already (it was stopped); there is nothing left to free.
        }
    }

    /** Forgets the oldest results of terminals that ended and were released, past the last {@link KEPT_RESULTS}. */
    private prune(): void {
        const done = [...this.open].filter(([, terminal]) => retired(terminal) && terminal.ended !== undefined);

        const oldest = done.slice(0, Math.max(0, done.length - KEPT_RESULTS));

        for (const [terminalId] of oldest) {
            this.open.delete(terminalId);
        }
    }

    private require(terminalId: unknown): OpenTerminal {
        const terminal = typeof terminalId === "string" ? this.open.get(terminalId) : undefined;

        if (terminal === undefined) {
            throw new RpcError(INVALID_PARAMS, "no such terminal");
        }

        return terminal;
    }

    /** Records how the command ended (its output is read now, before a release can free it) and says so. */
    private async watch(terminalId: string, terminal: OpenTerminal): Promise<void> {
        try {
            const exit = await terminal.exited;
            let output = "";
            let truncated = false;

            try {
                ({ output, truncated } = this.host.output(terminal.handle));
            } catch {
                // Released in the meantime: the row shows how it ended without what it printed.
            }

            const current = this.open.get(terminalId);

            if (current !== undefined) {
                current.ended = { exit, output, truncated };

                // The rows are told first: releasing prunes, and a cancelled command's result must still be there to show.
                this.ended(terminalId);

                // A command released while it ran keeps its handle until now, after its output was read. A cancelled one gives its handle
                // and its slot up here too, but not its result: the agent reads that until it releases the terminal.
                if (current.released || current.cancelled) {
                    this.freeHandle(current);
                }

                this.prune();
            }
        } catch {
            // The core no longer has it (stopped on quit): nothing will show it.
        }
    }
}
