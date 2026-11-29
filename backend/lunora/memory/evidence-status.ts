/**
 * How well a memory is backed, read from what the row already holds:
 *
 * - `stated`: the person said it themselves. They asked for it (`requested`), wrote it in settings (`manual`), or the row
 *   carries a verbatim quote of their typed words (`evidence`, which only `factEvidence` and `evidenceQuote` give).
 * - `confirmed`: two or more distinct sources back it (`sourceKeys`).
 * - `mentionedOnce`: one source, never backed again.
 *
 * A source is the message a statement was made in, or the app an import came from, so a repeated extraction of one
 * prompt or a second import from the same app adds nothing. The column is set from the first write that knows a source;
 * a row saved before it was (or one with no source to name) reads as `mentionedOnce` only while nothing has confirmed
 * it since it was saved, and as unknown (`undefined`) otherwise.
 *
 * Pure: the caller reads the row.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { MemoryEvidence } from "./evidence";
import type { ImportApp } from "./import-logic";

export const vEvidenceStatus = v.union(v.literal("confirmed"), v.literal("mentionedOnce"), v.literal("stated"));

export type EvidenceStatus = Infer<typeof vEvidenceStatus>;

/** Distinct sources kept per row: two already make a row confirmed, the rest keep a merge's count honest. */
export const MAX_SOURCE_KEYS = 6;

/**
 * A save's own write sets `lastConfirmedAt` within that write, a moment from `_creationTime`; any later confirmation is
 * another write, which moves it past this margin. Kept to one write's span so a restatement soon after is not missed.
 */
const NEVER_RECONFIRMED_MS = 5000;

export interface EvidenceStatusRow {
    _creationTime: number;
    _id: string;
    evidence?: MemoryEvidence | null;
    importedFrom?: ImportApp | null;
    lastConfirmedAt?: number | null;
    source?: string | null;
    sourceKeys?: ReadonlyArray<string> | null;
}

/** The source of a quoted statement: its message, else the moment it was said in its chat. */
export const evidenceSourceKey = (evidence: MemoryEvidence | null | undefined): string | undefined => {
    if (!evidence) {
        return undefined;
    }

    if (evidence.messageId !== undefined) {
        return `m:${evidence.messageId}`;
    }

    return evidence.at === undefined ? undefined : `t:${evidence.threadId ?? ""}@${String(evidence.at)}`;
};

/**
 * An import's source: the app, so importing the same list twice is one source. A file or a paste of no named app
 * (`other`) may come from any assistant, so each save is a source of its own.
 */
export const importSourceKey = (app: ImportApp, importId: string): string => (app === "other" ? `import:other@${importId}` : `import:${app}`);

/** A confirmation's source: its quote's, else the confirmation itself, so one never goes uncounted. */
export const confirmationSourceKey = (evidence: MemoryEvidence | null | undefined, now: number): string => evidenceSourceKey(evidence) ?? `c:${String(now)}`;

/** The keys a row starts with: the quote's message, else the import's app (an import save passes its own); none when neither is known. */
export const initialSourceKeys = (row: { evidence?: MemoryEvidence | null; importedFrom?: ImportApp | null; source?: string | null }): string[] | undefined => {
    // An older import of no named app gives no key here: which import it came from is unknown, so it counts as its own row.
    const app = row.source === "imported" && row.importedFrom !== "other" ? row.importedFrom : undefined;
    const key = evidenceSourceKey(row.evidence) ?? (app ? `import:${app}` : undefined);

    return key === undefined ? undefined : [key];
};

/** Whether nothing confirmed the row after the write that saved it. Unset `lastConfirmedAt` (the oldest rows) is unknown. */
const neverReconfirmed = (row: EvidenceStatusRow): boolean =>
    row.lastConfirmedAt !== undefined && row.lastConfirmedAt !== null && row.lastConfirmedAt - row._creationTime < NEVER_RECONFIRMED_MS;

/**
 * The sources a row is known to have: its stored keys, else its own origin (one source, whatever it was), and, when
 * something confirmed it before sources were counted, one more for that, so it never reads as mentioned once.
 */
const knownSourceKeys = (row: EvidenceStatusRow): ReadonlyArray<string> => {
    if (row.sourceKeys) {
        return row.sourceKeys;
    }

    const origin = initialSourceKeys(row) ?? [`row:${row._id}`];

    return neverReconfirmed(row) ? origin : [...origin, `uncounted:${row._id}`];
};

const capped = (keys: Iterable<string>): string[] => [...new Set(keys)].slice(0, MAX_SOURCE_KEYS);

/** The row's keys with `added` (a confirmation's source); the same source twice counts once. */
export const sourceKeysWith = (row: EvidenceStatusRow, added: string): string[] => capped([...knownSourceKeys(row), added]);

/** The keys of rows folded into one (a merge, a duplicate, a revision's combined wording, a promotion, a compression). */
export const mergedSourceKeys = (rows: ReadonlyArray<EvidenceStatusRow>): string[] => capped(rows.flatMap((row) => knownSourceKeys(row)));

export const evidenceStatusOf = (row: EvidenceStatusRow): EvidenceStatus | undefined => {
    if (row.source === "requested" || row.source === "manual" || row.evidence) {
        return "stated";
    }

    if (row.sourceKeys) {
        return row.sourceKeys.length >= 2 ? "confirmed" : "mentionedOnce";
    }

    // A summary or a promotion folds several rows: without counted sources, how many backed it is unknown.
    return row.source !== "compressed" && row.source !== "reflection" && neverReconfirmed(row) ? "mentionedOnce" : undefined;
};
