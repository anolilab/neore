/**
 * The page's question "which MCP servers do my other coding agents have here?", answered by the person on THIS computer.
 *
 * The page never gets a file, a path or a value. It asks over its own channel (`DEVICE_CHANNEL.mcpImport`, the main window's
 * top frame only, behind a switch the person turns on in the local window), the main process plans the read in Rust and asks
 * the person in a native dialog that names every file it will open, and the rows found are ticked in the local `device`
 * window, which this module talks to over `LOCAL_CHANNEL.mcpImport*`. Only when the person presses "send" does the page
 * receive `{ name, protocol, url }` of the ticked rows. Cancelling, closing the window, a plan or review that took too long
 * and a changed setting all end with nothing sent.
 *
 * Every plan and listing lives in memory here and in the core, never on disk. A header or variable value never reaches this
 * process (the core's output type has no field for one), and the window is told no header or variable name either.
 */
import { randomUUID } from "node:crypto";

import type { DeviceCore } from "./types";

/**
 * Project-level files are offered too: their servers have no project scope to land in, so they are added to the account and
 * the review says so. Switching this off refuses a project read (one place, so the choice is one line).
 */
export const PROJECT_FILES_OFFERED = true;

/** How long a plan may wait for its confirmation. */
export const PLAN_TTL_MS = 5 * 60_000;
/** How long a review may stay open; ticks are lost after it. */
export const REVIEW_TTL_MS = 10 * 60_000;
/** The confirmation names every file; a list too long to show whole is refused, never cut. */
export const MAX_DETAIL_CHARS = 1500;

export const SWITCHED_OFF = "importing MCP servers is switched off on this computer";

/** What the page asked for: tool ids and a scope, never a path. */
export interface ImportRequest {
    scope: "project" | "user";
    tools: string[];
}

/** What the page receives for a ticked row, and nothing more. */
export interface ImportedServer {
    name: string;
    protocol: "http" | "sse";
    url: string;
}

/** One entry of the core's listing (`device-core/src/mcp_import`): names and a vetted address, no value of any kind. */
interface CoreEntry {
    id: string;
    issues: string[];
    kind: "command" | "remote" | "unknown";
    name: string;
    protocol: "http" | "sse" | null;
    url: string | null;
}

interface CoreListing {
    entries: CoreEntry[];
    folderLabel: string | null;
    reason: string | null;
    scope: "project" | "user";
    status: "missing" | "read" | "refused";
    tool: string;
}

export interface ReviewRow {
    id: string;
    issues: string[];
    name: string;
    protocol: "http" | "sse";
    url: string;
}

export interface ReviewSkipped {
    issues: string[];
    name: string;
}

export interface ReviewFile {
    /** Why the file gave nothing, in words; empty when it was read. */
    note: string;
    rows: ReviewRow[];
    skipped: ReviewSkipped[];
    /** The tool, and the folder for a project file. */
    source: string;
}

/** What the local window draws. */
export interface ReviewView {
    /** Command servers found: counted only, to be reviewed in the Computer window (a later step). */
    commands: number;
    files: ReviewFile[];
    reviewId: string;
    scope: "project" | "user";
}

export const TOOL_LABEL: Record<string, string> = {
    claude: "Claude Code",
    cursor: "Cursor",
    gemini: "Gemini CLI",
    vscode: "VS Code",
    windsurf: "Windsurf",
};

/** The core's fixed issue codes in words. A code this build does not know is shown as a plain "cannot be imported". */
const ISSUE_TEXT: Record<string, string> = {
    address_fragment: "the address has a fragment",
    address_key_like: "the address may carry a key",
    address_query: "the address has a query, where a key often sits",
    address_userinfo: "the address has a login in it",
    ambiguous_transport: "it names both a command and an address",
    bad_address: "the address is not a public https address",
    bad_command: "the command is missing or not text",
    bad_name: "the name is empty",
    cwd: "it sets a working folder",
    duplicate_name: "another server of this file has the same name",
    env_var_reference: "a variable refers to another variable",
    inputs_reference: "it asks for an input, which is never prompted for",
    needs_this_computer: "only this computer can reach the address",
    no_transport: "it has neither a command nor an address",
    relative_command: "its command is a relative path",
    reserved_name: "the name is reserved",
    unknown_type: "its type is not known",
    var_reference: "it refers to a variable, which is never expanded",
};

export const issueText = (code: string): string => ISSUE_TEXT[code] ?? "it cannot be imported";

const REFUSED_FALLBACK = "the file could not be read";

interface Review {
    expiry: ReturnType<typeof setTimeout>;
    /** The pairing the review was opened under. */
    pairingEpoch: number;
    /** Rows by view id: what a tick means is decided here, not by the window. */
    rows: Map<string, ImportedServer>;
    settle: (servers: ImportedServer[]) => void;
    view: ReviewView;
}

export interface McpImportDependencies {
    /** The native question; the second button is `accept`, Cancel is the default. `true` only for `accept`. */
    confirm: (options: { accept: string; detail: string; message: string }) => Promise<boolean>;
    core: () => DeviceCore;
    now: () => number;
    /** Tells the local window: with `open`, bring it up on the review; without, a review ended and it should look again. */
    signal: (open: boolean) => void;
}

/** What the confirmation says before the files it names. */
const CONFIRM_MESSAGE = "Neore reads these files on this computer. Nothing is sent until you tick servers.";

export class McpImport {
    /** The page that asked is gone: what is in flight ends with nothing for it. */
    private abandoned = false;

    private busy = false;

    private review: Review | undefined;

    /** The first accepted confirmation of this run is the one that says "for this session"; it grants nothing beyond itself. */
    private sessionAllowed = false;

    public constructor(private readonly dependencies: McpImportDependencies) {}

    /** The page's call. Resolves with the ticked rows, or with nothing; throws only for a refusal. */
    public async request(request: ImportRequest): Promise<ImportedServer[]> {
        if (!PROJECT_FILES_OFFERED && request.scope === "project") {
            throw new Error("only the files of this computer's own user folders can be read");
        }

        if (this.busy) {
            throw new Error("an import is already open");
        }

        this.busy = true;
        this.abandoned = false;

        try {
            return await this.run(request);
        } finally {
            this.busy = false;
        }
    }

    /** The window's pull: the review waiting for ticks, or `null`. */
    public current(): ReviewView | null {
        return this.review?.view ?? null;
    }

    /** The person pressed "send": only the rows of `ids` that this review holds are handed to the page. */
    public send(reviewId: string, ids: string[]): void {
        const { review } = this;

        if (review === undefined || review.view.reviewId !== reviewId) {
            throw new Error("that review is no longer open");
        }

        const servers: ImportedServer[] = [];

        const unique = new Set(ids);

        for (const id of unique) {
            const row = review.rows.get(id);

            if (row === undefined) {
                throw new Error("that is not a row of this review");
            }

            servers.push({ name: row.name, protocol: row.protocol, url: row.url });
        }

        // Ticks were made under one pairing and one switch: a change since is a "no".
        if (!this.stillAllowed(review)) {
            this.finish(review, []);

            throw new Error("settings changed while you were choosing, so nothing was sent");
        }

        this.finish(review, servers);
    }

    /** The person closed the review without sending. */
    public cancel(reviewId: string): void {
        if (this.review?.view.reviewId === reviewId) {
            this.finish(this.review, []);
        }
    }

    /** A setting changed: a review whose switch went off, or whose pairing moved, is over (off and on again does not bring it back). */
    public settingsChanged(): void {
        if (this.review !== undefined && !this.stillAllowed(this.review)) {
            this.finish(this.review, []);
        }
    }

    /** The page that asked closed or loaded another document: nobody is left to take the ticks, so a waiting review and a question still in flight end. */
    public abandon(): void {
        this.abandoned = this.busy;
        this.windowClosed();
    }

    /** The local window closed: whatever it was asking is a "no". */
    public windowClosed(): void {
        if (this.review !== undefined) {
            this.finish(this.review, []);
        }
    }

    private stillAllowed(review: Review): boolean {
        const core = this.dependencies.core();

        return core.mcpImportAllowed() && core.pairingEpoch() === review.pairingEpoch;
    }

    private async run({ scope, tools }: ImportRequest): Promise<ImportedServer[]> {
        const core = this.dependencies.core();

        if (!core.mcpImportAllowed()) {
            throw new Error(SWITCHED_OFF);
        }

        const pairingEpoch = core.pairingEpoch();
        const plannedAt = this.dependencies.now();
        const { detail, id } = JSON.parse(await core.mcpImportPlan(tools, scope)) as { detail: string; id: number };

        if (detail.length === 0 || detail.length > MAX_DETAIL_CHARS) {
            // Nothing to name, or more than one dialog can show whole: the person is never asked about files they cannot read.
            core.mcpImportDiscard(id);

            throw new Error(detail.length === 0 ? "there is no file to read for these tools" : "too many files to name in one question; ask for fewer tools");
        }

        const accept = this.sessionAllowed ? "Read these files" : "Allow for this session";
        const confirmed = await this.dependencies.confirm({ accept, detail, message: CONFIRM_MESSAGE });

        if (!confirmed) {
            core.mcpImportDiscard(id);

            return [];
        }

        this.sessionAllowed = true;

        if (this.abandoned) {
            core.mcpImportDiscard(id);

            return [];
        }

        if (this.dependencies.now() - plannedAt > PLAN_TTL_MS) {
            core.mcpImportDiscard(id);

            throw new Error("the question waited too long; ask again");
        }

        const listings = JSON.parse(await core.mcpImportRun(id)) as CoreListing[];

        if (this.abandoned) {
            return [];
        }

        return await this.open(listings, scope, pairingEpoch);
    }

    private open(listings: CoreListing[], scope: ImportRequest["scope"], pairingEpoch: number): Promise<ImportedServer[]> {
        const { rows, view } = buildView(listings, scope);

        return new Promise((resolve) => {
            this.review = {
                expiry: setTimeout(() => this.cancel(view.reviewId), REVIEW_TTL_MS),
                pairingEpoch,
                rows,
                settle: resolve,
                view,
            };
            this.dependencies.signal(true);
        });
    }

    private finish(review: Review, servers: ImportedServer[]): void {
        clearTimeout(review.expiry);

        if (this.review === review) {
            this.review = undefined;
        }

        review.settle(servers);
        this.dependencies.signal(false);
    }
}

const sourceOf = (listing: CoreListing): string => {
    const tool = TOOL_LABEL[listing.tool] ?? listing.tool;

    return listing.scope === "project" ? `${tool}, folder ${listing.folderLabel ?? "?"}` : tool;
};

const noteOf = (listing: CoreListing): string => {
    if (listing.status === "read") {
        return "";
    }

    return listing.status === "missing" ? "there is no file" : `skipped: ${listing.reason ?? REFUSED_FALLBACK}`;
};

const buildView = (listings: CoreListing[], scope: ImportRequest["scope"]): { rows: Map<string, ImportedServer>; view: ReviewView } => {
    const rows = new Map<string, ImportedServer>();
    let commands = 0;

    const files = listings.map((listing, index): ReviewFile => {
        const file: ReviewFile = {
            note: noteOf(listing),
            rows: [],
            skipped: [],
            source: sourceOf(listing),
        };

        for (const entry of listing.entries) {
            if (entry.kind === "command") {
                commands += 1;
            } else if (entry.kind === "remote" && entry.url !== null && entry.protocol !== null) {
                // Entry ids count from zero in each file: the file's place makes the row's id unique across the review.
                const id = `${index}:${entry.id}`;

                rows.set(id, { name: entry.name, protocol: entry.protocol, url: entry.url });
                file.rows.push({ id, issues: entry.issues.map((code) => issueText(code)), name: entry.name, protocol: entry.protocol, url: entry.url });
            } else {
                file.skipped.push({ issues: entry.issues.map((code) => issueText(code)), name: entry.name });
            }
        }

        return file;
    });

    return { rows, view: { commands, files, reviewId: randomUUID(), scope } };
};
