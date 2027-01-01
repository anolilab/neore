/**
 * The findings store of a pull request, as data: how a new answer of the guide is folded into what Neore already found.
 *
 * Pure: no host, no database, no model. The answer reaches this module only through `assembleGuide`, so everything here is
 * already checked against the diff; what this module decides is what the answer is allowed to CHANGE: a finding is marked fixed
 * only for a file that was read whole in this reading, a dismissal is never undone by a model, and an id that was not sent is ignored.
 */
import { omit } from "../lib/collections";
import { cutText } from "../lib/cut-text";
import type { GuideSide } from "./guide-logic";

export type FindingSeverity = "minor" | "must_fix" | "should_fix" | null;
export type FindingState = "dismissed" | "fixed" | "left" | "open";
export type DismissReason = "accepted" | "later" | "not_a_problem";

export interface Finding {
    arrival: "first" | "late" | "new";
    body: string;
    dismissal?: { at: number; note: string; reason: DismissReason };
    firstSeenAt: number;
    firstSeenSha: string;
    id: string;
    inReview: boolean;
    lastReadSha: string;
    line: number;
    path: string;
    settledSha?: string;
    severity: FindingSeverity;
    side: GuideSide;
    startLine: number | null;
    state: FindingState;
    title: string;
}

export interface ThreadDismissal {
    at: number;
    note: string;
    reason: DismissReason;
    threadId: string;
}

/**
 * How a file counted in one reading, from what was SENT to the model:
 * - `read`: the host's patch was whole and was sent whole (an empty patch counts).
 * - `cut`: only its start was sent. `not_sent`: the budget was used up, or it lay past the list. `mechanical`: left out on purpose.
 * - `no_diff`: the host sent no patch.
 */
export type FileReadState = "cut" | "mechanical" | "no_diff" | "not_sent" | "read";
export type UnreadState = Exclude<FileReadState, "read">;

export interface SentFile {
    path: string;
    state: FileReadState;
}

export interface Reading {
    at: number;
    /** Absent once dropped to fit the row: not the same as no file having a hash. */
    hashes?: { hash: string; path: string }[];
    headSha: string;
    leftOut: number;
    previousHeadSha: string | null;
    readCount: number | null;
    source: "cloud" | "host";
    total: number;
    unread: { path: string; state: UnreadState }[];
    /** Set only when `unread` was cut to fit the row. */
    unreadCount?: number;
}

export interface ProposedFinding {
    body: string;
    line: number;
    path: string;
    severity: FindingSeverity;
    side: GuideSide;
    startLine: number | null;
    title: string;
}

export interface EarlierAnswer {
    id: string;
    line: number | null;
    state: "fixed" | "open";
}

export const MAX_FINDINGS = 100;
export const MAX_THREAD_DISMISSALS = 200;
/** What a row of findings may take as JSON. */
export const MAX_FINDINGS_BYTES = 1_000_000;
export const MAX_TITLE = 200;
export const MAX_FINDING_BODY = 4000;

const DAY_MS = 24 * 60 * 60 * 1000;

export const FINDINGS_KEPT_MS = 90 * DAY_MS;
export const FINDINGS_KEPT_AFTER_CLOSE_MS = 14 * DAY_MS;

/** A finding's identity across readings: the same place, and the same words once case, spacing and punctuation are set aside. */
export const findingKey = (path: string, side: GuideSide, title: string): string =>
    `${path}\u{0}${side}\u{0}${title
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
        .trim()}`;

/** The title of a finding the model gave none for: the first line of its body, cut. */
export const titleOf = (title: string, body: string): string => {
    const given = title.trim();

    if (given !== "") {
        return cutText(given, MAX_TITLE);
    }

    return cutText((body.trim().split("\n", 1)[0] ?? "").trim(), 80);
};

/** Whether a reading lists every file it saw: only then is "this file was not there before" known. */
const membersKnown = (reading: Reading): boolean =>
    reading.source === "cloud" && reading.hashes !== undefined && reading.unreadCount === undefined && reading.leftOut === 0;

const arrivalOf = (path: string, now: { hashes: Map<string, string> }, before: Reading | null): Finding["arrival"] => {
    if (before === null) {
        return "first";
    }

    const earlier = before.hashes?.find((entry) => entry.path === path)?.hash;
    const current = now.hashes.get(path);

    if (earlier !== undefined && current !== undefined) {
        return earlier === current ? "late" : "new";
    }

    if (membersKnown(before) && before.unread.every((entry) => entry.path !== path) && earlier === undefined) {
        return "new";
    }

    return "first";
};

export interface FoldInput {
    earlier: ReadonlyArray<EarlierAnswer>;
    found: ReadonlyArray<ProposedFinding>;
    hashes: ReadonlyArray<{ hash: string; path: string }>;
    headSha: string;
    leftOut: number;
    newId: () => string;
    now: number;
    /** The reading before this one, as stored. */
    previous: Reading | null;
    sent: ReadonlyArray<SentFile>;
    source: "cloud" | "host";
    /** The findings as stored, read in the same transaction. */
    stored: ReadonlyArray<Finding>;
    total: number;
}

const SETTLED_RANK: Record<FindingState, number> = { dismissed: 1, fixed: 0, left: 0, open: 2 };

const settledRank = (finding: Finding): number => SETTLED_RANK[finding.state];

/** Makes room within the cap: the oldest fixed or left first, then the oldest dismissed. An open finding is never dropped. */
export const capFindings = (findings: Finding[]): Finding[] => {
    const excess = findings.length - MAX_FINDINGS;

    if (excess <= 0) {
        return findings;
    }

    const drop = new Set(
        findings
            .filter((finding) => finding.state !== "open")
            .toSorted((a, b) => settledRank(a) - settledRank(b) || a.firstSeenAt - b.firstSeenAt)
            .slice(0, excess)
            .map((finding) => finding.id),
    );

    // Only open ones left over the cap: the oldest of them go, so the bound holds.
    return findings.filter((finding) => !drop.has(finding.id)).slice(-MAX_FINDINGS);
};

export const foldFindings = (input: FoldInput): { findings: Finding[]; reading: Reading } => {
    const { headSha, now } = input;
    const states = new Map(input.sent.map((file) => [file.path, file.state]));
    const hashes = new Map(input.hashes.map((entry) => [entry.path, entry.hash]));
    const answers = new Map(input.earlier.map((answer) => [answer.id, answer]));
    let findings: Finding[] = input.stored.map((finding) => {
        const answer = answers.get(finding.id);
        // Which files a coding agent read is not known, so its word alone never settles a finding.
        const wasRead = input.source === "cloud" && states.get(finding.path) === "read";
        const wasSeen = wasRead || (input.source === "host" && answer?.line !== undefined && answer.line !== null);

        if (finding.state === "open") {
            // A file that is no longer changed, when the whole list was seen, has left the pull request.
            if (input.leftOut === 0 && !states.has(finding.path)) {
                return { ...finding, settledSha: headSha, state: "left" as const };
            }

            if (answer?.state === "fixed" && wasRead) {
                return { ...finding, settledSha: headSha, state: "fixed" as const };
            }

            if (answer?.state === "open" && wasSeen) {
                return {
                    ...finding,
                    lastReadSha: headSha,
                    ...(answer.line !== null && { line: answer.line, startLine: answer.line === finding.line ? finding.startLine : null }),
                };
            }
        }

        return finding;
    });
    const byKey = new Map(findings.map((finding) => [findingKey(finding.path, finding.side, finding.title), finding.id]));

    for (const proposal of input.found) {
        const title = titleOf(proposal.title, proposal.body);
        const key = findingKey(proposal.path, proposal.side, title);
        const sameId = byKey.get(key);
        const same = sameId === undefined ? undefined : findings.find((finding) => finding.id === sameId);
        const fresh = {
            body: cutText(proposal.body, MAX_FINDING_BODY),
            lastReadSha: headSha,
            line: proposal.line,
            severity: proposal.severity,
            startLine: proposal.startLine,
            title,
        };

        if (same === undefined) {
            const id = input.newId();

            byKey.set(key, id);
            findings.push({
                ...fresh,
                arrival: arrivalOf(proposal.path, { hashes }, input.previous),
                firstSeenAt: now,
                firstSeenSha: headSha,
                id,
                inReview: false,
                path: proposal.path,
                side: proposal.side,
                state: "open",
            });
        } else if (same.state !== "dismissed") {
            // Open: updated in place. Fixed or left: open again.
            findings = findings.map((finding) => {
                if (finding.id !== same.id) {
                    return finding;
                }

                return { ...omit(finding, ["settledSha"]), ...fresh, state: "open" as const };
            });
        }
    }

    const unread = input.sent.filter((file): file is { path: string; state: UnreadState } => file.state !== "read");
    const reading: Reading = {
        at: now,
        hashes: [...input.hashes],
        headSha,
        leftOut: input.leftOut,
        previousHeadSha: input.previous?.headSha ?? null,
        readCount: input.source === "cloud" ? input.sent.length - unread.length : null,
        source: input.source,
        total: input.total,
        unread: input.source === "cloud" ? unread : [],
    };

    return { findings: capFindings(findings), reading };
};

const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * Brings a row within its byte bound without refusing the write: the hashes go first (a later reading then cannot call a file
 * unchanged), then the list of unread files is cut with its count kept, and last the oldest settled findings go.
 */
export const fitRow = (row: { findings: Finding[]; reading: Reading | null; threads: ThreadDismissal[] }): typeof row => {
    let { findings, reading } = row;
    const fits = (): boolean => bytesOf({ findings, reading, threads: row.threads }) <= MAX_FINDINGS_BYTES;

    if (fits() || reading === null) {
        return row;
    }

    reading = omit(reading, ["hashes"]);

    if (!fits()) {
        reading = { ...reading, unread: [], unreadCount: reading.unreadCount ?? reading.unread.length };
    }

    while (!fits() && findings.some((finding) => finding.state !== "open")) {
        const oldest = findings
            .filter((finding) => finding.state !== "open")
            .toSorted((a, b) => settledRank(a) - settledRank(b) || a.firstSeenAt - b.firstSeenAt)[0]!;

        findings = findings.filter((finding) => finding.id !== oldest.id);
    }

    return { findings, reading, threads: row.threads };
};

/** The reading as the page gets it: without the hashes a later reading compares against. */
export const readingView = (reading: Reading | null): Omit<Reading, "hashes"> | null => {
    if (reading === null) {
        return null;
    }

    return omit(reading, ["hashes"]);
};
