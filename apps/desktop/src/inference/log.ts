/**
 * How the requests to a server went: when, who asked, how long it took, and why one failed. Never what was asked or answered.
 * Kept on this computer, the newest {@link MAX_ENTRIES}, for the figures and the advice the window shows.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { LocalRefusal } from "@neore/ai/models";

import type { Priority } from "./queue";
import type { TokenCounts } from "./usage";

/**
 * Why a request got no good answer. `unreachable`: no connection was made. `dropped`: the server broke off mid-answer. `empty`: it
 * ended well with no text. `line-full` and `wait-expired`: it never got a turn here. `cancelled`: whoever asked gave up.
 */
export type FailureCause = "cancelled" | "dropped" | "empty" | "line-full" | "unknown" | "unreachable" | "wait-expired" | LocalRefusal;

export interface RequestEntry extends TokenCounts {
    /** When it was sent or given up, in epoch milliseconds. */
    at: number;
    cause?: FailureCause;
    durationMs: number;
    /** The server that answered in place of `serverId`, which was down. */
    fallbackId?: string;
    model?: string;
    serverId: string;
    source: Priority;
    /** The server's HTTP status, when it answered. */
    status?: number;
    ttftMs?: number;
    waitedMs: number;
}

const MAX_ENTRIES = 500;
/** Writing after every request would touch the disk for each of an agent's many calls. */
const WRITE_DELAY_MS = 2000;

export interface ServerStats {
    /** Share of the prompt tokens the server had cached, over the entries that say. */
    cacheRate?: number;
    failed: number;
    lastFailure?: { at: number; cause: FailureCause; status?: number };
    requests: number;
    tokens: number;
    /** Reply tokens per second after the first token, over the entries that say. */
    tokensPerSecond?: number;
    /** The middle one: a single model load does not move it. */
    ttftMs?: number;
}

const sum = (values: ReadonlyArray<number>): number => values.reduce((total, value) => total + value, 0);

const median = (values: ReadonlyArray<number>): number | undefined => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** What a cancelled request says about a server is nothing: it counts in neither column. */
export const statsOf = (entries: ReadonlyArray<RequestEntry>): ServerStats => {
    const counted = entries.filter(({ cause }) => cause !== "cancelled");
    const failures = counted.filter(({ cause }) => cause !== undefined);
    const last = failures.at(-1);
    const timed = counted.filter((entry): entry is RequestEntry & { completionTokens: number; ttftMs: number } => {
        const { completionTokens = 0, durationMs, ttftMs } = entry;

        return completionTokens > 1 && ttftMs !== undefined && durationMs > ttftMs;
    });
    const cached = counted.filter((entry) => entry.cachedTokens !== undefined && (entry.promptTokens ?? 0) > 0);
    const ttftMs = median(counted.flatMap((entry) => entry.ttftMs ?? []));

    return {
        ...(cached.length > 0 && {
            cacheRate: Math.min(1, sum(cached.map(({ cachedTokens = 0 }) => cachedTokens)) / sum(cached.map(({ promptTokens = 0 }) => promptTokens))),
        }),
        failed: failures.length,
        ...(last?.cause !== undefined && { lastFailure: { at: last.at, cause: last.cause, ...(last.status !== undefined && { status: last.status }) } }),
        requests: counted.length,
        tokens: sum(counted.map(({ completionTokens = 0, promptTokens = 0 }) => completionTokens + promptTokens)),
        ...(timed.length > 0 && {
            tokensPerSecond:
                (sum(timed.map(({ completionTokens }) => completionTokens)) / sum(timed.map(({ durationMs, ttftMs: first }) => durationMs - first))) * 1000,
        }),
        ...(ttftMs !== undefined && { ttftMs }),
    };
};

const readEntries = (file: string): RequestEntry[] => {
    try {
        const stored = JSON.parse(readFileSync(file, "utf8")) as unknown;

        return Array.isArray(stored)
            ? (stored as (Partial<RequestEntry> | null)[]).filter(
                  (entry): entry is RequestEntry => typeof entry?.at === "number" && typeof entry.serverId === "string" && typeof entry.durationMs === "number",
              )
            : [];
    } catch {
        return [];
    }
};

export class RequestLog {
    #entries: RequestEntry[];

    readonly #file: string;

    #timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(file: string) {
        this.#file = file;
        this.#entries = readEntries(file).slice(-MAX_ENTRIES);
    }

    public add(entry: RequestEntry): void {
        this.#entries = [...this.#entries, entry].slice(-MAX_ENTRIES);
        this.#schedule();
    }

    /** A removed server's requests go with it. */
    public forget(serverId: string): void {
        this.#entries = this.#entries.filter((entry) => entry.serverId !== serverId && entry.fallbackId !== serverId);
        this.#schedule();
    }

    /** The requests this server answered or failed: one a fallback took is the fallback's. */
    public statsOf(serverId: string): ServerStats {
        return statsOf(this.#entries.filter((entry) => (entry.fallbackId ?? entry.serverId) === serverId));
    }

    /** Writes now: the app is quitting. */
    public flush(): void {
        if (this.#timer === undefined) {
            return;
        }

        clearTimeout(this.#timer);
        this.#write();
    }

    #schedule(): void {
        this.#timer ??= setTimeout(() => {
            this.#write();
        }, WRITE_DELAY_MS);
        this.#timer.unref();
    }

    #write(): void {
        const draft = `${this.#file}.tmp`;

        this.#timer = undefined;

        try {
            mkdirSync(path.dirname(this.#file), { recursive: true });
            writeFileSync(draft, JSON.stringify(this.#entries), { mode: 0o600 });
            renameSync(draft, this.#file);
        } catch (error) {
            // Figures only: a full disk must not fail a request.
            console.warn("[neore-desktop] could not write the inference request log:", (error as Error).message);
        }
    }
}
