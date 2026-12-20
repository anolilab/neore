/**
 * Command (stdio) servers found in other coding agents' USER-level config files, offered in the local `device` window.
 *
 * This is the one path a command line from those files is ever shown, and it is never the page's: it is reached only over
 * `LOCAL_CHANNEL.mcpCommands*` (the device window, sender-checked in `index.ts`), it has no scope (a project file is not read
 * for a command: a planted `.mcp.json` must not be able to start a program), and the page's switch does not gate it because no
 * page asks. The person clicks "look", a native dialog names every file whole before Rust opens any, the rows are ticked in
 * the window, and each ticked server is confirmed once more here with its exact command line and network tier. Only then does
 * the core write the server to this computer's local settings, after the files hash as they did when the person looked.
 *
 * An environment value never reaches this process: the core's listing carries the NAMES of variables and keeps the values.
 * Everything shown came from a file, so the window renders it with `textContent` only.
 */
import { randomUUID } from "node:crypto";

import { issueText, MAX_DETAIL_CHARS, TOOL_LABEL } from "./mcp-import";
import { NETWORK_LABELS } from "./network-labels";
import type { DeviceCore, NetworkTier } from "./types";
import { serverSandboxText } from "./window/server-network";

/** The tools whose user-level files may hold a command server (VS Code has no user-level file). */
export const COMMAND_TOOLS = ["claude", "cursor", "gemini", "windsurf"] as const;

/** A review left open this long is closed. */
export const COMMANDS_REVIEW_TTL_MS = 10 * 60_000;

/**
 * Variables that change which code a program loads or finds. Their values are not shown (they stay on this computer),
 * so the question says that these are set, because the line shown would not tell what runs.
 */
const LOADER_VARIABLES = new Set(["_JAVA_OPTIONS", "BASH_ENV", "DYLD_FRAMEWORK_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "ENV", "JAVA_TOOL_OPTIONS", "LD_LIBRARY_PATH", "LD_PRELOAD", "NODE_OPTIONS", "NODE_PATH", "PATH", "PERL5OPT", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT"]);

/** The core's fixed skip codes in words. */
const SKIP_TEXT: Record<string, string> = {
    bad_value: "its command, an argument or a variable is not plain text, or a variable name cannot be used",
    cannot_start: "the sandbox cannot start it on this computer",
    hidden_characters: "its command line holds a character that is not shown, so what is shown would not be what runs",
    name_collision: "its name could share tool names with a server already set up here, or offered before it",
    project_scoped: "it belongs to one folder in that file, not to the account",
    server_limit: "this computer already holds as many servers as it may",
    unusable: "its name or size is not one this computer's server settings take",
};

const skipText = (code: string): string => SKIP_TEXT[code] ?? "it cannot be added";

/** A variable value that names another variable stays as written, whatever the tool would have done with it. */
const noteText = (code: string): string => code === "env_var_reference" ? "a variable's value refers to another variable; it is kept exactly as written and never expanded" : issueText(code);

/** One server of the core's listing: names and the command line, never a variable value. */
interface CoreRow {
    args: string[];
    command: string | null;
    envNames: string[];
    id: string;
    issues: string[];
    name: string;
    network: NetworkTier;
    networkGap: string | null;
    offered: boolean;
    sandboxed: boolean;
    skips: string[];
}

interface CoreFile {
    entries: CoreRow[];
    reason: string | null;
    status: "missing" | "read" | "refused";
    tool: string;
}

export interface CommandRowView {
    /** Variable names, never values. */
    envNames: string[];
    id: string;
    /** The command and its arguments as one line: what would run. `null` unless the row can be ticked. */
    line: string | null;
    name: string;
    /** The tier the server would get, in words. */
    network: string;
    /** Why a row cannot be ticked, or what to look at on one that can. */
    notes: string[];
}

export interface CommandsFileView {
    note: string;
    rows: CommandRowView[];
    source: string;
}

/** What the local window draws. */
export interface CommandsView {
    files: CommandsFileView[];
    reviewId: string;
}

/** What the window is told after "add": names and reasons, never a command or a value. */
export interface CommandsResult {
    added: string[];
    /** Ticked servers the person said no to. */
    declined: number;
    skipped: { name: string; reasons: string[] }[];
}

interface Held {
    coreId: number;
    expiry: ReturnType<typeof setTimeout>;
    /** The confirmation of each row that may be ticked, built once from the core's listing. */
    questions: Map<string, { detail: string; name: string }>;
    view: CommandsView;
}

export interface McpCommandsDependencies {
    /** The native question; the second button is `accept`, Cancel is the default. `true` only for `accept`. */
    confirm: (options: { accept: string; detail: string; message: string }) => Promise<boolean>;
    core: () => DeviceCore;
}

const CONFIRM_FILES = "Neore reads these files on this computer to find command servers. Nothing is added until you tick a server and confirm it.";

export class McpCommands {
    /** Confirmations of one "add" are open: a second one waits for no one, it is refused. */
    private adding = false;

    private busy = false;

    /** Counts the times the window closed, so a question or a read that outlives its window is seen. */
    private closings = 0;

    private held: Held | undefined;

    public constructor(private readonly dependencies: McpCommandsDependencies) {}

    /** The window's "look": plans, asks the person naming the files, reads, and opens the review. `null` when the person said no. */
    public async start(): Promise<CommandsView | null> {
        if (this.busy) {
            throw new Error("a review of command servers is already being set up");
        }

        this.busy = true;

        try {
            this.cancelHeld();

            return await this.run();
        } finally {
            this.busy = false;
        }
    }

    /** The window's pull: the review on screen, or `null`. */
    public current(): CommandsView | null {
        return this.held?.view ?? null;
    }

    /**
     * The person pressed "add": each ticked server is confirmed once more with its exact command line, then the core writes the
     * ones confirmed. The review ends with a write or an error; with nothing confirmed it stays open.
     */
    public async add(reviewId: string, ids: string[]): Promise<CommandsResult> {
        const { held } = this;

        if (held === undefined || held.view.reviewId !== reviewId) {
            throw new Error("that review is no longer open");
        }

        if (this.adding) {
            throw new Error("servers are already being confirmed");
        }

        this.adding = true;

        try {
            return await this.confirmAndAdd(held, ids);
        } finally {
            this.adding = false;
        }
    }

    /** The person closed the review without adding. */
    public cancel(reviewId: string): void {
        if (this.held?.view.reviewId === reviewId) {
            this.cancelHeld();
        }
    }

    /** The local window closed: nothing is left to tick. */
    public windowClosed(): void {
        this.closings += 1;
        this.cancelHeld();
    }

    private async confirmAndAdd(held: Held, ids: string[]): Promise<CommandsResult> {
        // Every tick is checked before the person is asked about any, so a wrong id never leaves a half-confirmed list.
        const asked = [...new Set(ids)].map((id) => {
            const question = held.questions.get(id);

            if (question === undefined) {
                throw new Error("that is not a row of this review");
            }

            return { id, question };
        });
        const skipped: CommandsResult["skipped"] = [];
        const confirmed: string[] = [];
        let declined = 0;

        for (const { id, question } of asked) {
            if (question.detail.length > MAX_DETAIL_CHARS) {
                skipped.push({ name: question.name, reasons: ["it is too long to be confirmed whole"] });
                continue;
            }

            // One native question at a time, in the order ticked: a person answers each before the next appears.
            // eslint-disable-next-line no-await-in-loop
            const yes = await this.dependencies.confirm({ accept: "Add this server", detail: question.detail, message: `Add “${question.name}” as a local server?` });

            if (yes) {
                confirmed.push(id);
            } else {
                declined += 1;
            }

            // The review may have been closed while a question was open.
            if (this.held !== held) {
                throw new Error("that review is no longer open");
            }
        }

        if (confirmed.length === 0) {
            return { added: [], declined, skipped };
        }

        // The core consumes the review, whether it writes or refuses.
        this.end(held);

        const written = JSON.parse(await this.dependencies.core().mcpCommandsAdd(held.coreId, confirmed)) as { added: string[]; skipped: { name: string; skips: string[] }[] };

        return {
            added: written.added,
            declined,
            skipped: [
                ...skipped,
                ...written.skipped.map((other) => {
                    return { name: other.name, reasons: other.skips.map((code) => skipText(code)) };
                }),
            ],
        };
    }

    private cancelHeld(): void {
        const { held } = this;

        if (held !== undefined) {
            this.end(held);
            this.dependencies.core().mcpCommandsDiscard(held.coreId);
        }
    }

    private end(held: Held): void {
        clearTimeout(held.expiry);

        if (this.held === held) {
            this.held = undefined;
        }
    }

    private async run(): Promise<CommandsView | null> {
        const core = this.dependencies.core();
        const opened = this.closings;
        const { detail, id } = JSON.parse(await core.mcpCommandsPlan([...COMMAND_TOOLS])) as { detail: string; id: number };

        if (detail.length === 0 || detail.length > MAX_DETAIL_CHARS) {
            // Nothing to name, or more than one dialog can show whole: the person is never asked about files they cannot read.
            core.mcpCommandsDiscard(id);

            throw new Error(detail.length === 0 ? "there is no file to read" : "too many files to name in one question");
        }

        // A window closed while the question was open is a "no": nothing is read for a window that is gone.
        if (!await this.dependencies.confirm({ accept: "Read these files", detail, message: CONFIRM_FILES }) || this.closings !== opened) {
            core.mcpCommandsDiscard(id);

            return null;
        }

        const files = JSON.parse(await core.mcpCommandsRun(id)) as CoreFile[];

        if (this.closings !== opened) {
            core.mcpCommandsDiscard(id);

            return null;
        }

        const { questions, view } = buildView(files);
        const held: Held = {
            coreId: id,
            expiry: setTimeout(() => this.cancel(view.reviewId), COMMANDS_REVIEW_TTL_MS),
            questions,
            view,
        };

        this.held = held;

        return view;
    }
}

const sourceOf = (file: CoreFile): string => TOOL_LABEL[file.tool] ?? file.tool;

const noteOf = (file: CoreFile): string => {
    if (file.status === "read") {
        return file.entries.length === 0 ? "no command servers" : "";
    }

    return file.status === "missing" ? "there is no file" : `skipped: ${file.reason ?? "the file could not be read"}`;
};

const NEEDS_QUOTES = /[\s"]/u;

/** A word of a command line as the person reads it: one with a space or a quote in it is quoted, so a boundary is never lost. */
const wordOf = (word: string): string => word === "" || NEEDS_QUOTES.test(word) ? `"${word.replaceAll('"', String.raw`\"`)}"` : word;

/** How the server would start, in the words the settings use for a server already set up. */
const startText = (row: CoreRow): string => serverSandboxText({ name: row.name, networkGap: row.networkGap, note: "", problem: null, sandboxed: row.sandboxed }).trim();

/** The variables that change which code runs, by name; their values are not shown. */
const loaderVariables = (row: CoreRow): string[] => row.envNames.filter((name) => LOADER_VARIABLES.has(name));

/** What the person is asked about one server: the exact line that will run, where it came from, the network it gets and whether it is sandboxed. */
const questionOf = (row: CoreRow, line: string, source: string): { detail: string; name: string } => {
    const lines = ["This computer will run:", "", line, "", `From the ${source} file. Network: ${NETWORK_LABELS[row.network]}. ${startText(row)}`];

    if (row.envNames.length > 0) {
        lines.push(`Variables set for it, values kept on this computer: ${row.envNames.join(", ")}.`);
    }

    const loaders = loaderVariables(row);

    if (loaders.length > 0) {
        lines.push(`${loaders.join(", ")} can change which code it loads, and its value is not shown here.`);
    }

    if (row.issues.includes("env_var_reference")) {
        lines.push("A variable's value refers to another variable. It is kept exactly as written and never expanded.");
    }

    return { detail: lines.join("\n"), name: row.name };
};

const buildView = (files: CoreFile[]): { questions: Held["questions"]; view: CommandsView } => {
    const questions: Held["questions"] = new Map();

    const views = files.map((file): CommandsFileView => {
        const source = sourceOf(file);

        return {
            note: noteOf(file),
            rows: file.entries.map((row): CommandRowView => {
                const line = row.offered && row.command !== null ? [row.command, ...row.args].map((word) => wordOf(word)).join(" ") : null;

                if (line !== null) {
                    questions.set(row.id, questionOf(row, line, source));
                }

                // A server that will run without the sandbox, or with its network open anyway, is a warning in the list as well.
                const warning = line !== null && (!row.sandboxed || row.networkGap !== null) ? [startText(row)] : [];

                return {
                    envNames: row.envNames,
                    id: row.id,
                    line,
                    name: row.name,
                    network: NETWORK_LABELS[row.network],
                    notes: [...warning, ...row.skips.map((code) => skipText(code)), ...row.issues.map((code) => noteText(code))],
                };
            }),
            source,
        };
    });

    return { questions, view: { files: views, reviewId: randomUUID() } };
};
