/**
 * The guide of a pull request, as data: what a model's answer is allowed to become.
 *
 * The model is shown the diff and asked for stops in reading order, but its answer is
 * input, never structure. `assembleGuide` decides the structure itself: which files are
 * mechanical (by name and shape, not by the model's say-so), the order of the groups, that
 * every changed file is covered, which line ranges exist in the diff, and which proposals
 * survive (a comment on a diff line, a label, and nothing else). A pull request body that
 * talks the model into a different shape therefore changes the words of a guide, not its form.
 *
 * Pure: no host, no database, no model.
 */
import { hasHiddenText, stripHiddenText } from "@neore/ai/utils";

import { GENERATED_PATHS, LOCKFILES } from "./file-kinds";
import type { EarlierAnswer, FindingSeverity, ProposedFinding } from "./findings-logic";
import type { PullRequestFile } from "./types";

export type GuideFile = Pick<PullRequestFile, "additions" | "deletions" | "patch" | "patchState" | "path" | "previousPath" | "status">;

export type GuideSide = "new" | "old";

export interface GuideRange {
    end: number;
    side: GuideSide;
    start: number;
}

export interface GuideStopFile {
    path: string;
    ranges: GuideRange[];
}

/**
 * - `core`: the change itself. - `dependent`: what leans on it.
 * - `mechanical`: renames, snapshots, lockfiles, generated output: always last but one.
 * - `uncovered`: files the guide did not place, so none is silently missing.
 */
export type GuideStopKind = "core" | "dependent" | "mechanical" | "uncovered";

export interface GuideStop {
    explanation: string;
    files: GuideStopFile[];
    id: string;
    kind: GuideStopKind;
    title: string;
}

export type ProposalStatus = "applied" | "dismissed" | "proposed";

/** A label the guide suggests. A comment it suggests is a finding (`findings-logic.ts`), not a proposal of the guide row. */
export interface LabelProposal {
    id: string;
    kind: "label";
    name: string;
    reason: string;
    status: ProposalStatus;
}

/** An earlier finding as the model was shown it: the short id it answers with, and where the server maps it back. */
export interface EarlierSent {
    id: string;
    /** The line it stood at when it was shown: the line judged when the answer names none. */
    line: number;
    path: string;
    short: string;
    side: GuideSide;
}

export interface AssembledGuide {
    /** The model's word on findings it was shown, by the server's id; an id that was not sent is gone. */
    earlier: EarlierAnswer[];
    /** The comments the answer proposed, checked against the diff: they become findings, not proposals of the guide row. */
    findings: ProposedFinding[];
    /** Changed files the host would not list, so no guide can name them. */
    leftOut: number;
    /** Labels only. */
    proposals: LabelProposal[];
    stops: GuideStop[];
    summary: string;
}

export const MAX_STOPS = 40;
export const MAX_RANGES_PER_FILE = 6;
export const MAX_PROPOSALS = 20;
export const MAX_LABEL_PROPOSALS = 5;
const MAX_TITLE = 200;
const MAX_EXPLANATION = 2000;
/** An answer's path, before it is decoded: a source path of up to 4,096 characters, and each character escapes to at most 10. */
const MAX_ANSWER_PATH = 40_960;
const MAX_SUMMARY = 2000;
const MAX_COMMENT = 4000;
const MAX_FINDING_TITLE = 200;
const MAX_LABEL = 50;

// ─── The diff ───────────────────────────────────────────────────────────────

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u;

export interface PatchLines {
    /** The hunk each shown line belongs to, per side: a multi-line comment must stay inside one hunk. */
    newHunks: Map<number, number>;
    newLines: Set<number>;
    oldHunks: Map<number, number>;
    oldLines: Set<number>;
}

/** The line numbers a patch shows on each side: the only lines a range or a comment may name. */
export const parsePatchLines = (patch: string | null): PatchLines => {
    const lines: PatchLines = { newHunks: new Map(), newLines: new Set(), oldHunks: new Map(), oldLines: new Set() };

    if (patch === null) {
        return lines;
    }

    let oldLine = 0;
    let newLine = 0;
    let inHunk = false;
    let hunk = -1;

    for (const row of patch.split("\n")) {
        const header = HUNK.exec(row);

        if (header) {
            oldLine = Number(header[1]);
            newLine = Number(header[2]);
            inHunk = true;
            hunk += 1;
            continue;
        }

        if (!inHunk || row.startsWith("\\")) {
            continue;
        }

        if (row.startsWith("+")) {
            lines.newLines.add(newLine);
            lines.newHunks.set(newLine, hunk);
            newLine += 1;
        } else if (row.startsWith("-")) {
            lines.oldLines.add(oldLine);
            lines.oldHunks.set(oldLine, hunk);
            oldLine += 1;
        } else {
            lines.newLines.add(newLine);
            lines.newHunks.set(newLine, hunk);
            lines.oldLines.add(oldLine);
            lines.oldHunks.set(oldLine, hunk);
            newLine += 1;
            oldLine += 1;
        }
    }

    return lines;
};

// ─── Mechanical changes ─────────────────────────────────────────────────────

/** Renames, snapshots, lockfiles and generated output: read last, and not by the model's choice. */
export const isMechanicalFile = (file: GuideFile): boolean => {
    const name = file.path.slice(file.path.lastIndexOf("/") + 1);

    if (LOCKFILES.has(name) || GENERATED_PATHS.some((pattern) => pattern.test(file.path))) {
        return true;
    }

    return file.status === "renamed" && file.additions === 0 && file.deletions === 0;
};

// ─── Reading the model's answer ─────────────────────────────────────────────

const record = (value: unknown): Record<string, unknown> | null =>
    typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** Characters a path cannot show, by class: controls, format, private-use, surrogates, line separators and variation selectors. */
const UNSHOWN_IN_PATH = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}\u{FE00}-\u{FE0F}]/u;

/**
 * Whether the prompt's cleaner would remove this character, or the strict check flags it. Asked of each character on its
 * own, so the escape set is at least the cleaner's: a character the cleaner could remove is always escaped first.
 */
const removedByCleaner = (char: string): boolean => hasHiddenText(char, { strict: true }) || stripHiddenText(char).removed > 0;

/** Characters that need a look to be classed: anything outside printable ASCII, and the line breaks and tabs a patch keeps. */
const NEEDS_LOOK = /[^\n\t\u{20}-\u{7E}]/u;
/**
 * A visible letter needs no look. An invisible letter (a Hangul filler is category Lo) is default-ignorable, so it is not
 * taken for granted: it is checked like any other character.
 */
const VISIBLE_LETTER = /\p{L}/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

/**
 * `text` with each hidden character written as an escape, so a reader sees that it is there. A backslash is doubled, so an
 * escape already written in the source reads differently from the character it spells. Line breaks and tabs stay as they
 * are, so a patch keeps its shape. A patch's text is evidence for the model: it is shown, not removed.
 */
/**
 * One character as a patch shows it. A backslash is doubled only where it could read as an escape: before another backslash,
 * before a `u`, or before a character that is itself written as one. Other backslashes (a regex's `\d`, a string's `\n`) read as written. `next` is
 * the character after it.
 */
export const showHiddenChar = (char: string, next: string | undefined): string => {
    if (char === BACKSLASH) {
        return next === BACKSLASH || next === "u" || (next !== undefined && NEEDS_LOOK.test(next)) ? BACKSLASH + BACKSLASH : char;
    }

    if (!NEEDS_LOOK.test(char) || (VISIBLE_LETTER.test(char) && !DEFAULT_IGNORABLE.test(char))) {
        return char;
    }

    return UNSHOWN_IN_PATH.test(char) || removedByCleaner(char) ? escapeChar(char) : char;
};

/** `value` with each character shown as `showHiddenChar` shows it. */
export const showHiddenText = (value: string): string => {
    const chars = [...value];

    return chars.map((char, index) => showHiddenChar(char, chars[index + 1])).join("");
};

/** A character escaped as `\uXXXX`, or `\u{XXXXX}` past the BMP. */
const escapeChar = (char: string): string => {
    const hex = (char.codePointAt(0) ?? 0).toString(16).toUpperCase();

    return hex.length > 4 ? String.raw`\u{${hex}}` : String.raw`\u${hex.padStart(4, "0")}`;
};

const BACKSLASH = "\\";

/**
 * A changed file's path as the prompt shows it, in a form that can be read back exactly. A literal backslash is doubled,
 * and each character that cannot be shown, or that the prompt's cleaner would remove, is written as an escape. The cleaner
 * therefore leaves the path unchanged, and the agent names the file in this same form.
 */
export const encodePath = (path: string): string =>
    [...path]
        .map((char) => {
            if (char === BACKSLASH) {
                return BACKSLASH + BACKSLASH;
            }

            return UNSHOWN_IN_PATH.test(char) || removedByCleaner(char) ? escapeChar(char) : char;
        })
        .join("");

/** The escapes `encodePath` writes: a doubled backslash, `\uXXXX`, and `\u{X…}` past the BMP. */
const ESCAPE_IN_PATH = /\\\\|\\u\{([\dA-Fa-f]{1,6})\}|\\u([\dA-Fa-f]{4})/gu;

/**
 * The real path an answer names, read back from `encodePath`'s form. Its inverse: `decodePath(encodePath(p)) === p` for
 * every path, so two different files never read as one. A text that is not in that form is read as written.
 */
export const decodePath = (value: string): string =>
    value.replaceAll(ESCAPE_IN_PATH, (match: string, braced: string | undefined, plain: string | undefined) => {
        if (braced === undefined && plain === undefined) {
            return BACKSLASH;
        }

        const code = Number.parseInt(braced ?? plain ?? "", 16);

        return code <= 1_114_111 ? String.fromCodePoint(code) : match;
    });

const wholeLine = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null);

const sideOf = (value: unknown): GuideSide | null => (value === "new" || value === "old" ? value : null);

const linesOf = (lines: Map<string, PatchLines>, path: string, side: GuideSide): Set<number> => {
    const known = lines.get(path);

    return (side === "new" ? known?.newLines : known?.oldLines) ?? new Set<number>();
};

const rangesOf = (value: unknown, path: string, lines: Map<string, PatchLines>): GuideRange[] => {
    if (!Array.isArray(value)) {
        return [];
    }

    const ranges: GuideRange[] = [];

    for (const entry of value) {
        const candidate = record(entry);
        const start = wholeLine(candidate?.start);
        const end = wholeLine(candidate?.end);
        const side = sideOf(candidate?.side);

        if (start === null || end === null || side === null || end < start) {
            continue;
        }

        // A range is worth pointing at when it touches a line the diff shows on that side.
        const shown = linesOf(lines, path, side);

        if ([...shown].some((line) => line >= start && line <= end)) {
            ranges.push({ end, side, start });
        }

        if (ranges.length >= MAX_RANGES_PER_FILE) {
            break;
        }
    }

    return ranges;
};

interface ModelStop {
    explanation: string;
    files: GuideStopFile[];
    role: "core" | "dependent";
    title: string;
}

const modelStopsOf = (value: unknown, byPath: Map<string, GuideFile>, lines: Map<string, PatchLines>): ModelStop[] => {
    if (!Array.isArray(value)) {
        return [];
    }

    const stops: ModelStop[] = [];

    for (const entry of value.slice(0, MAX_STOPS)) {
        const candidate = record(entry);
        const files: GuideStopFile[] = [];
        const seen = new Set<string>();

        const named: unknown[] = Array.isArray(candidate?.files) ? candidate.files : [];

        for (const entryNamed of named) {
            const fileEntry = record(entryNamed);
            const path = decodePath(text(fileEntry?.path, MAX_ANSWER_PATH));
            const known = byPath.get(path);

            // A path the pull request does not change, a mechanical file, or one the stop already names is not a place to read.
            if (!known || isMechanicalFile(known) || seen.has(path)) {
                continue;
            }

            seen.add(path);
            files.push({ path, ranges: rangesOf(fileEntry?.ranges, path, lines) });
        }

        if (files.length > 0) {
            // Anything but an explicit "core" reads as a dependent: the model does not get to invent a third kind.
            stops.push({
                explanation: text(candidate?.explanation, MAX_EXPLANATION),
                files,
                role: candidate?.role === "core" ? "core" : "dependent",
                title: text(candidate?.title, MAX_TITLE),
            });
        }
    }

    return stops;
};

const SEVERITIES: ReadonlySet<string> = new Set(["minor", "must_fix", "should_fix"]);

const severityOf = (value: unknown): FindingSeverity => (typeof value === "string" && SEVERITIES.has(value) ? (value as FindingSeverity) : null);

const proposalsOf = (
    value: unknown,
    byPath: Map<string, GuideFile>,
    lines: Map<string, PatchLines>,
): { findings: ProposedFinding[]; proposals: LabelProposal[] } => {
    const findings: ProposedFinding[] = [];
    const proposals: LabelProposal[] = [];

    if (!Array.isArray(value)) {
        return { findings, proposals };
    }

    for (const entry of value) {
        if (findings.length + proposals.length >= MAX_PROPOSALS) {
            break;
        }

        const candidate = record(entry);
        const id = `proposal-${String(findings.length + proposals.length + 1)}`;

        if (candidate?.kind === "comment") {
            const path = decodePath(text(candidate.path, MAX_ANSWER_PATH));
            const known = byPath.get(path);
            const body = text(candidate.body, MAX_COMMENT);
            const line = wholeLine(candidate.line);
            const side = sideOf(candidate.side);

            if (!known || body === "" || line === null || side === null) {
                continue;
            }

            const startLine = wholeLine(candidate.startLine);
            const shown = linesOf(lines, path, side);
            const hunks = side === "new" ? lines.get(path)?.newHunks : lines.get(path)?.oldHunks;

            // A comment the host would refuse (a line outside the diff, or a range across two hunks) is not worth proposing.
            if (!shown.has(line) || (startLine !== null && (startLine >= line || !shown.has(startLine) || hunks?.get(startLine) !== hunks?.get(line)))) {
                continue;
            }

            findings.push({ body, line, path, severity: severityOf(candidate.severity), side, startLine, title: text(candidate.title, MAX_FINDING_TITLE) });
        } else if (candidate?.kind === "label" && proposals.length < MAX_LABEL_PROPOSALS) {
            // eslint-disable-next-line no-control-regex -- a label with a control character is not a label
            const name = text(candidate.name, MAX_LABEL).replaceAll(/[\u{0}-\u{1F}\u{7F}]/gu, "");

            if (name === "") {
                continue;
            }

            proposals.push({ id, kind: "label", name, reason: text(candidate.reason, MAX_EXPLANATION), status: "proposed" });
        }
    }

    return { findings, proposals };
};

const earlierOf = (value: unknown, sent: ReadonlyArray<EarlierSent>, lines: Map<string, PatchLines>): EarlierAnswer[] => {
    if (!Array.isArray(value)) {
        return [];
    }

    const byShort = new Map(sent.map((entry) => [entry.short, entry]));
    const answers = new Map<string, EarlierAnswer>();

    for (const entry of value) {
        const candidate = record(entry);
        const known = typeof candidate?.id === "string" ? byShort.get(candidate.id) : undefined;
        const state = candidate?.state;

        // An id that was not sent, or a state that is neither of the two, is ignored.
        if (known === undefined || (state !== "fixed" && state !== "open")) {
            continue;
        }

        const given = wholeLine(candidate?.line);
        const shows = (line: number): boolean => linesOf(lines, known.path, known.side).has(line);

        // No line given is not a line the diff does not show: that one is judged, and is not "did not move".
        answers.set(known.id, {
            id: known.id,
            line: given !== null && shows(given) ? given : null,
            shown: shows(given ?? known.line),
            state,
        });
    }

    return [...answers.values()];
};

// ─── The guide ──────────────────────────────────────────────────────────────

/**
 * Builds the guide from what the model said, in the order and with the coverage this module decides.
 * `files` is the FULL list of changed files, not the subset whose patches fit the prompt.
 */
export const assembleGuide = (
    files: ReadonlyArray<GuideFile>,
    output: unknown,
    leftOut: number,
    earlierSent: ReadonlyArray<EarlierSent> = [],
): AssembledGuide => {
    const byPath = new Map(files.map((entry) => [entry.path, entry]));
    const lines = new Map(files.map((entry) => [entry.path, parsePatchLines(entry.patch)]));
    const answer = record(output);
    const modelStops = modelStopsOf(answer?.stops, byPath, lines);

    // The core change goes first even when the model named none.
    if (modelStops.length > 0 && modelStops.every((stop) => stop.role !== "core")) {
        modelStops[0] = { ...modelStops[0]!, role: "core" };
    }

    const ordered = [...modelStops.filter((stop) => stop.role === "core"), ...modelStops.filter((stop) => stop.role === "dependent")];
    const stops: GuideStop[] = ordered.map((stop, index) => {
        return { explanation: stop.explanation, files: stop.files, id: `stop-${String(index + 1)}`, kind: stop.role, title: stop.title };
    });
    const placed = new Set(stops.flatMap((stop) => stop.files.map((entry) => entry.path)));
    const mechanical = files.filter((entry) => isMechanicalFile(entry));
    const mechanicalPaths = new Set(mechanical.map((entry) => entry.path));
    const uncovered = files.filter((entry) => !placed.has(entry.path) && !mechanicalPaths.has(entry.path));

    if (mechanical.length > 0) {
        stops.push({
            explanation: "",
            files: mechanical.map((entry) => {
                return { path: entry.path, ranges: [] };
            }),
            id: "mechanical",
            kind: "mechanical",
            title: "",
        });
    }

    if (uncovered.length > 0) {
        stops.push({
            explanation: "",
            files: uncovered.map((entry) => {
                return { path: entry.path, ranges: [] };
            }),
            id: "uncovered",
            kind: "uncovered",
            title: "",
        });
    }

    const { findings, proposals } = proposalsOf(answer?.proposals, byPath, lines);

    return { earlier: earlierOf(answer?.earlier, earlierSent, lines), findings, leftOut, proposals, stops, summary: text(answer?.summary, MAX_SUMMARY) };
};

// ─── Freshness ──────────────────────────────────────────────────────────────

export type GuideFreshness = "current" | "stale";

/** A guide is about one head commit; once the pull request has another, it is offered for regeneration. */
export const guideFreshness = (guideHeadSha: string, currentHeadSha: string): GuideFreshness => (guideHeadSha === currentHeadSha ? "current" : "stale");

/** A guide that has been "generating" this long is not: its job or its host turn is gone. */
export const GUIDE_RUN_WINDOW_MS = 30 * 60 * 1000;

/** The most guides kept for one pull request: the latest heads, so a regenerate does not grow the table. */
export const GUIDES_KEPT_PER_PULL = 3;

type GuideStatus = "failed" | "generating" | "ready";

export const isRunning = (guide: { status: GuideStatus; updatedAt: number }, now: number): boolean =>
    guide.status === "generating" && now - guide.updatedAt < GUIDE_RUN_WINDOW_MS;

/** What the page is told: a run that outlived its window reads as abandoned rather than spinning for ever. */
export const effectiveStatus = (guide: { status: GuideStatus; updatedAt: number }, now: number): GuideStatus =>
    guide.status === "generating" && !isRunning(guide, now) ? "failed" : guide.status;

interface Pickable {
    createdAt: number;
    headSha: string;
    status: GuideStatus;
}

/**
 * Which stored guide a pull request at `headSha` shows: the newest one for that head (whatever its state), else the
 * newest finished guide for an earlier head, offered as stale, else the newest attempt.
 */
export const pickGuide = <T extends Pickable>(guides: ReadonlyArray<T>, headSha: string): { freshness: GuideFreshness; guide: T } | null => {
    const newest = (rows: ReadonlyArray<T>): T | undefined => rows.toSorted((a, b) => b.createdAt - a.createdAt)[0];
    const current = newest(guides.filter((guide) => guide.headSha === headSha));

    if (current) {
        return { freshness: "current", guide: current };
    }

    const earlier = newest(guides.filter((guide) => guide.status === "ready")) ?? newest(guides);

    return earlier ? { freshness: "stale", guide: earlier } : null;
};

// ─── Host guides ────────────────────────────────────────────────────────────

/** The characters of a reply read in looking for the answer, summed over every candidate start. */
const MAX_JSON_SCAN_CHARS = 4_000_000;

/**
 * The longest answer the search can return, and what unmatched braces may cost once an answer is found. An object longer than
 * this is not read as closed, so a reply full of unmatched braces costs this much once, not once per brace.
 */
const MAX_ANSWER_CHARS = 300_000;

const BRACE_STEP: Readonly<Record<string, number>> = { "{": 1, "}": -1 };

/** The end of the JSON object that opens at `start`, or -1: strings and escapes are skipped, so a brace inside text does not count. */
const objectEnd = (source: string, start: number, limit: number = source.length): number => {
    let depth = 0;
    let inString = false;

    for (let index = start; index < Math.min(limit, source.length); index += 1) {
        const char = source[index];

        if (inString) {
            if (char === "\\") {
                index += 1;
            } else if (char === '"') {
                inString = false;
            }
        } else if (char === '"') {
            inString = true;
        } else {
            depth += BRACE_STEP[char ?? ""] ?? 0;

            if (char === "}" && depth === 0) {
                return index;
            }
        }
    }

    return -1;
};

const hasStops = (value: unknown): boolean => typeof value === "object" && value !== null && Array.isArray((value as { stops?: unknown }).stops);

/**
 * The JSON object a coding agent answered with, out of whatever text surrounds it (prose, a fenced block): the LAST
 * object that has a `stops` array. The transcript can echo text a pull request planted, and an agent that echoes a diff
 * has any number of braces before its answer, so the scan runs from the end and the first hit is the agent's last word.
 * An object nested in the answer that also has `stops` is met first, then replaced by the answer enclosing it. `null`
 * when there is none. Bounded by the characters read, not by a count of braces: a reply full of unmatched ones costs a fixed amount,
 * and an answer up to {@link MAX_ANSWER_CHARS} is read whole however much sits inside it.
 */
export const extractJsonObject = (reply: string, stats?: { scanned: number }): unknown => {
    let budget = MAX_JSON_SCAN_CHARS;
    // What unmatched braces may still cost once an answer is found. Objects that close are charged to `budget` only: the
    // enclosing answer and the objects nested in it are read to look for it, and must not eat the allowance meant for strays.
    let unmatchedBudget = Infinity;
    let found: { end: number; value: unknown } | null = null;

    for (let from = reply.lastIndexOf("{"); from !== -1 && budget > 0 && unmatchedBudget > 0; from = reply.lastIndexOf("{", from - 1)) {
        const reach = Math.min(budget, found === null ? budget : MAX_ANSWER_CHARS);
        const end = objectEnd(reply, from, from + reach);
        const read = (end === -1 ? Math.min(reply.length, from + reach) : end + 1) - from;

        budget -= read;

        if (end === -1) {
            unmatchedBudget -= read;
        }

        if (stats) {
            stats.scanned += read;
        }

        // Once an answer is found, only an object that ENCLOSES it can replace it: that is the same answer with the hit
        // nested inside (`"metadata":{"stops":[]}`), whereas one that ends before it is an earlier, echoed answer.
        if (end !== -1 && (found === null || end > found.end)) {
            try {
                const parsed = JSON.parse(reply.slice(from, end + 1)) as unknown;

                if (hasStops(parsed)) {
                    found = { end, value: parsed };
                    unmatchedBudget = Math.min(unmatchedBudget, MAX_ANSWER_CHARS);
                }
            } catch {
                // Not JSON: try the previous opening brace.
            }
        }

        if (from === 0) {
            break;
        }
    }

    return found?.value ?? null;
};

/**
 * Whether an approved folder is plausibly the repository: its label ends in the repository's name, or names the whole
 * `owner/name` path. A label is the user's own text, so this only offers a choice; the coding agent is told to check the remote.
 */
const PATH_SEPARATOR = /[/\\]/u;

export const folderMatchesRepo = (folderLabel: string, repo: string): boolean => {
    // Azure DevOps' names hold spaces, which an address has encoded and a folder has not.
    const name = repo
        .slice(repo.lastIndexOf("/") + 1)
        .replaceAll("%20", " ")
        .toLowerCase();
    const label = folderLabel.trim().toLowerCase();
    const last = label.split(PATH_SEPARATOR).findLast((segment) => segment !== "") ?? "";

    return name !== "" && (last === name || label.includes(repo.toLowerCase()));
};
