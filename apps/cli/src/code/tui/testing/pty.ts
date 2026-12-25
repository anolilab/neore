/**
 * The real program under a real pseudo-terminal, for the tests: `src/bin.ts` bundled as it is shipped, run by node on a pty,
 * with a headless terminal that draws what it writes and answers its questions. A test types, and waits for words to be on the
 * screen; nothing here sleeps.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/* eslint-disable import/no-extraneous-dependencies -- only the tests load this file */
import headless from "@xterm/headless";
import { build } from "esbuild";
import type { IPty } from "node-pty";
import { spawn } from "node-pty";

const FAKE_AGENT = fileURLToPath(new URL("../../fake-agent.mjs", import.meta.url));
const ENTRY = fileURLToPath(new URL("../../../bin.ts", import.meta.url));
const POLICY = fileURLToPath(new URL("../../../../../../packages/ai/src/organization-policy/index.ts", import.meta.url));

/** A planted key: no test may find it on a screen, in an argument or in a file. */
export const KEY = "planted-value-of-a-key";

/** Longer than any step takes on a busy machine; only a test that fails waits for it. */
const WAIT_LIMIT_MS = 20_000;

const quote = (text: string): string => `'${text.replaceAll("'", String.raw`'\''`)}'`;

/** A folder with the bundled program, the scripted agent as a program, a project folder and a config folder. */
export class Workbench {
    public readonly agent: string;

    public readonly config: string;

    /** Loaded into the program with `--import`: it throws an error nobody catches on SIGXCPU. */
    public readonly faulty: string;

    public readonly folder: string;

    public readonly program: string;

    public readonly project: string;

    public constructor() {
        const made = mkdtempSync(join(tmpdir(), "neore-tui-"));

        this.folder = realpathSync(made);
        this.program = join(this.folder, "bin.mjs");
        this.project = join(this.folder, "project");
        this.config = join(this.folder, "config");
        this.agent = join(this.folder, "neore-host");
        mkdirSync(this.project);
        // It leaves its pid, so a test can tell that it is gone.
        writeFileSync(
            this.agent,
            `#!/bin/sh\necho $$ >> ${quote(join(this.folder, "agent.pid"))}\nexec ${quote(process.execPath)} ${quote(FAKE_AGENT)} "$@"\n`,
        );
        chmodSync(this.agent, 0o755);
        this.faulty = join(this.folder, "faulty.mjs");
        writeFileSync(this.faulty, 'process.on("SIGXCPU", () => { throw new Error("planted"); });\n');
    }

    public async bundle(): Promise<void> {
        await build({
            alias: { "@neore/ai/organization-policy": POLICY },
            bundle: true,
            entryPoints: [ENTRY],
            format: "esm",
            logLevel: "error",
            outfile: this.program,
            platform: "node",
            target: "node22",
        });
    }

    /** The scripted agents this bench started that still run. */
    public liveAgents(): number[] {
        const file = join(this.folder, "agent.pid");
        const pids = existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : [];

        return pids.filter((pid) => {
            try {
                process.kill(pid, 0);

                return true;
            } catch {
                return false;
            }
        });
    }

    /** Resolves once no agent runs: one that is killed takes a moment to be gone. */
    public async agentsGone(): Promise<void> {
        const until = Date.now() + WAIT_LIMIT_MS;

        while (this.liveAgents().length > 0 && Date.now() < until) {
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
        }
    }

    public remove(): void {
        rmSync(this.folder, { force: true, recursive: true });
    }
}

export interface RunOptions {
    agent?: string;
    /** Arguments after `neore`. */
    args?: string[];
    columns?: number;
    env?: Record<string, string>;
    /** False: a terminal that never answers a question. */
    isAnswering?: boolean;
    /** The window is smaller than the system says it is. */
    real?: { columns: number; rows: number };
    rows?: number;
    /** Run this shell command instead, with the command line of the program in `NEORE` (for `eval`). */
    shell?: string;
}

export class TerminalRun {
    public exit: { code: number; signal: number } | undefined;

    /** Everything the program wrote, as it wrote it. */
    public raw = "";

    /** What the terminal would answer, held back while `holdAnswers` is on. */
    private held: string[] | undefined;

    private readonly pty: IPty;

    private readonly terminal: InstanceType<typeof headless.Terminal>;

    private waiting: (() => void)[] = [];

    public constructor(bench: Workbench, options: RunOptions = {}) {
        const { columns = 80, rows = 24 } = options;
        const line = [process.execPath, bench.program, "code", "--agent-path", options.agent ?? bench.agent, ...(options.args ?? [])];
        const env = {
            ANTHROPIC_API_KEY: KEY,
            HOME: bench.folder,
            LANG: "en_US.UTF-8",
            PATH: process.env["PATH"] ?? "",
            TERM: "xterm-256color",
            XDG_CONFIG_HOME: bench.config,
            ...options.env,
        };
        const [file, args] = options.shell === undefined ? [line[0] ?? "", line.slice(1)] : ["/bin/bash", ["--noprofile", "--norc", "-i", "-c", options.shell]];

        this.terminal = new headless.Terminal({
            allowProposedApi: true,
            cols: options.real?.columns ?? columns,
            rows: options.real?.rows ?? rows,
            scrollback: 0,
        });
        this.pty = spawn(file, args, {
            cols: columns,
            cwd: bench.project,
            env: { ...env, NEORE: line.map((part) => quote(part)).join(" ") },
            name: env.TERM,
            rows,
        });
        this.terminal.onData((answer) => {
            if (options.isAnswering === false) {
                return;
            }

            if (this.held) {
                this.held.push(answer);
            } else {
                this.pty.write(answer);
            }
        });
        this.pty.onData((data) => {
            this.raw += data;
            this.terminal.write(data, () => {
                this.wake();
            });
        });
        this.pty.onExit(({ exitCode, signal }) => {
            this.exit = { code: exitCode, signal: signal ?? 0 };
            this.terminal.write("", () => {
                this.wake();
            });
        });
    }

    public get pid(): number {
        return this.pty.pid;
    }

    /** The rows of the screen, without the spaces at their ends. */
    public get rows(): string[] {
        const { active } = this.terminal.buffer;

        return Array.from(
            { length: this.terminal.rows },
            (_, index) =>
                active
                    .getLine(active.viewportY + index)
                    ?.translateToString(true)
                    .trimEnd() ?? "",
        );
    }

    public get screen(): string {
        return this.rows.join("\n");
    }

    public get isFullScreen(): boolean {
        return this.terminal.buffer.active.type === "alternate";
    }

    /** The modes a program must give back: marked pastes and automatic wrap. */
    public get modes(): { isPasteMarked: boolean; isWrapping: boolean } {
        return { isPasteMarked: this.terminal.modes.bracketedPasteMode, isWrapping: this.terminal.modes.wraparoundMode };
    }

    public type(text: string): void {
        this.pty.write(text);
    }

    public resize(columns: number, rows: number): void {
        this.terminal.resize(columns, rows);
        this.pty.resize(columns, rows);
    }

    /** The window gets smaller and the system is not told, so neither is the program. */
    public shrinkUntold(columns: number, rows: number): void {
        this.terminal.resize(columns, rows);
    }

    /** The terminal goes away, as when an SSH connection drops. */
    public hangUp(): void {
        this.pty.kill("SIGHUP");
    }

    /** From now on the terminal's answers wait, as on a slow line. */
    public holdAnswers(): void {
        this.held = [];
    }

    public releaseAnswers(): void {
        const held = this.held ?? [];

        this.held = undefined;

        for (const answer of held) {
            this.pty.write(answer);
        }
    }

    /** Resolves when `isTrue` is, looked at after everything the program writes. A wait in vain fails with what is on the screen. */
    public async until(isTrue: () => boolean): Promise<void> {
        let isLate = false;
        const limit = setTimeout(() => {
            isLate = true;
            this.wake();
        }, WAIT_LIMIT_MS);

        try {
            while (!isTrue()) {
                if (isLate) {
                    throw new Error(`Waited in vain. Exit: ${JSON.stringify(this.exit)}. The screen:\n${this.screen}`);
                }

                const { promise, resolve } = Promise.withResolvers<void>();

                this.waiting.push(resolve);
                await promise;
            }
        } finally {
            clearTimeout(limit);
        }
    }

    public async sees(words: string): Promise<void> {
        await this.until(() => this.screen.includes(words));
    }

    public async ended(): Promise<{ code: number; signal: number }> {
        await this.until(() => this.exit !== undefined);

        return this.exit ?? { code: -1, signal: 0 };
    }

    public end(): void {
        if (!this.exit) {
            this.pty.kill("SIGKILL");
        }

        this.terminal.dispose();
    }

    private wake(): void {
        const { waiting } = this;

        this.waiting = [];

        for (const resolve of waiting) {
            resolve();
        }
    }
}
