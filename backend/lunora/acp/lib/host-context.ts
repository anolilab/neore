/**
 * The account guidance a coding agent on a paired computer is told beside the person's own text: the thread's project
 * rule files, then the person's own enabled skills, then the team notes they wrote (`docs/agents/acp-context.md`). A pure
 * function: callers pass rows, it reads nothing and sends nothing. The text and the skill and rule rows are people's own:
 * never logged, only counts and sizes.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { sha256Hex } from "../../lib/crypto";
import { REDACTED, redactSecrets } from "../../lib/secret-redaction";
import { TEAM_NOTES_PREAMBLE } from "../../project-notes/frame";
import type { HostTeamNote } from "../../project-notes/host";
import { oneLine, type RuleFile } from "../../projects/rule-files";
import { HOST_CONTEXT_BUDGET_BYTES } from "./constants";

/**
 * The fields of a skill row the composer reads, and no others: `config`, `variables` (and their defaults), `source` beyond
 * its type, tags and bundled files are not part of the type, so none can reach the text. `enabled` is the caller's
 * `userSkills` row.
 */
export interface HostContextSkill {
    description: string;
    enabled: boolean;
    instructions: string;
    name: string;
    /** Someone other than its owner wrote into it (`skills.othersWroteAt`): its text is not the caller's, so it is never sent. */
    othersWroteAt?: number;
    slug: string;
    source: { type: Doc<"skills">["source"]["type"] };
    userId: string;
    /** The row's stored visibility: `organization` means admins of the organization can edit its instructions. Absent reads as private. */
    visibility?: string;
}

export interface HostContextInput {
    /** Whether the caller owns the thread's project (`mayEditProject` for an organization's): rule files are sent for nobody else. */
    callerOwnsProject: boolean;
    /** The thread's organization, when it is filed under one: its agent gets no personal skills. */
    organizationId?: string | null;
    /** The digest of what the session was last given, if anything; see {@link composeHostContext}. */
    previousDigest?: string;
    /** The project's rule files in its order (`projectRuleFiles`, a legacy `context` first). */
    ruleFiles: ReadonlyArray<RuleFile>;
    skills: ReadonlyArray<HostContextSkill>;
    /** The team notes of the project the caller wrote, in the order to tell them (`project-notes/host.ts`). */
    teamNotes?: ReadonlyArray<HostTeamNote>;
    /** The caller: a skill of anyone else (a marketplace install, one shared by an organization) is never sent. */
    userId: string;
}

export interface HostContextEntry {
    bytes: number;
    kind: "rule_file" | "rule_list" | "skill" | "team_note";
    name: string;
    /** Secret-shaped text in it was replaced. */
    redacted: boolean;
}

export interface HostContextResult {
    /** The size of `text` in UTF-8 bytes. */
    bytes: number;
    /** The SHA-256 of the guidance itself, without the replacement line: the same set gives the same digest whatever came before. */
    digest: string;
    /** Entries left out whole: `size` did not fit; `pattern` is a rule file whose file pattern held secret-shaped text, which cannot be sent as the scope it was saved with. */
    omitted: (HostContextEntry & { reason: "pattern" | "size" })[];
    /** The entries the current guidance holds, also when `text` is `""` because the session already has it (the digest is unchanged). */
    sent: HostContextEntry[];
    /**
     * The current guidance holds a skill not written in the editor (a repository import, an upload, a marketplace copy) or a team
     * note, also when `text` is `""`: the session stays marked tainted.
     */
    tainted: boolean;
    /** What to send, or `""` when there is nothing new to say (the digest equals `previousDigest`, or nothing was ever sent and nothing is configured). */
    text: string;
}

/** What marks a replacement of guidance sent earlier. */
export const HOST_CONTEXT_REPLACEMENT = "This replaces the guidance sent earlier in this session; follow only this one.";

/** Sent when the set became empty after something was sent: a request to the agent, not a revocation of what it already holds. */
export const HOST_CONTEXT_WITHDRAWAL = "No guidance is configured now; earlier guidance no longer applies.";

const SEPARATOR = "\n\n";
const AUTO_LIST_HEADER = "Instruction files kept in the app (their text is not sent here):";
/** Room kept for the closing line, which is two short sentences with counts. */
const CLOSING_RESERVE_BYTES = 256;
/**
 * Only a skill written in the editor is the person's own text. `official` rows are copies of a marketplace skill (`forkSkill`), and a
 * repository or an upload is imported: those taint the session.
 */
const NATIVE_SOURCES: ReadonlySet<string> = new Set(["editor"]);
/**
 * Control characters the computer refuses (all but tab, line feed and carriage return), and the invisible formatting
 * characters (soft hyphen, zero-width and direction marks, word joiner, byte-order mark) that can split a label such as
 * `pass\u{200B}word` from the detector while it still reads as one word to the agent.
 */
// eslint-disable-next-line no-control-regex -- stripping them is the point
const CONTROL_CHARACTERS = /[\u{0}-\u{8}\v\f\u{E}-\u{1F}\u{7F}-\u{9F}\u{AD}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{FEFF}]/gu;

/** With the `u` flag a valid pair is one code point, so `\p{Cs}` matches only an unpaired half. */
const UNPAIRED_SURROGATE = /\p{Cs}/gu;

/** A quoted value made only of placeholders and spaces, such as `"{{API_KEY}}"`. */
const PLACEHOLDER_ONLY_QUOTED = /(["'`])(?:\s|\{\{[a-z_][\w.]*\}\})*\1/gi;

const WHITESPACE = /\s+/g;

/** DEL, the C1 controls and format characters inside a glob pattern are kept as the saved pattern spells them, as JSON escapes (JSON itself escapes only the C0 controls; the computer refuses the rest raw). */
const FORMAT_CHARACTERS = /[\u{7F}-\u{9F}\u{AD}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{FEFF}]/gu;

/** A skill's `{{NAME}}` placeholder (the shape `skills/constants.ts#VARIABLE_REGEX` matches). */
const PLACEHOLDER = /\{\{[a-z_][\w.]*\}\}/gi;
const MAX_PLACEHOLDER_NAME = 200;

/** Blank lines before a rule's text (not the indentation of its first line). */
const LEADING_BLANK_LINES = /^(?:[\t ]*\r?\n)+/;

/** Line breaks inside a glob pattern; the heading is one line. */
const LINE_BREAKS = /[\r\n]+/g;

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;
/**
 * What `text` costs inside the call's JSON input: its UTF-8 bytes after JSON escaping, without the quotes. The block rides in a JSON string,
 * and the input is capped as a whole, so it is this size, not the raw one, that the budget counts (a newline or a quote costs two bytes).
 */
const jsonBytes = (text: string): number => byteLength(JSON.stringify(text)) - 2;

/**
 * The one place a managed policy would plug in (a future organization setting of `off | rules | all`). Today every
 * thread that passed the organization cap is allowed. A policy never writes into the user's own rows.
 */
export const hostContextAllowed = (_ctx: MutationCtx | QueryCtx, _organizationId: string | null | undefined): Promise<boolean> => Promise.resolve(true);

interface Candidate {
    kind: HostContextEntry["kind"];
    name: string;
    /** Set on a candidate that cannot be sent whole, with why: it goes to `omitted`, not `sent`. */
    omitReason?: "pattern";
    redacted: boolean;
    /** The send is signed tainted: an imported skill, or a team note. */
    taint: boolean;
    text: string;
}

/**
 * Control characters out, then the secret scan. Two things stand in the detector's way and are read around, so the entry is read
 * four ways: with each control character taken out and read as a space (taking one out can join two words the detector tells
 * apart), and with each `{{NAME}}` placeholder taken out and read as a space (a placeholder is no value, `token={{API_TOKEN}}` must
 * stay, and the scan cannot read through one). No secret in any reading: the text stays, placeholders and all. A reading that
 * finds one: its redaction is the text (its placeholders go with it). Readings that find one and disagree about what to replace:
 * the whole entry is held back. A secret that spans lines is found as it is in any scan.
 */
/**
 * Whether a placeholder's name is a secret written in the placeholder's shape (`{{ghp_...}}`). The detector wants a word boundary
 * before a provider prefix, and an underscore is a word character, so each tail of the name that starts after an underscore is
 * read too (`{{deploy_ghp_...}}`). The name itself is never rewritten into prose: `{{PASSWORD_IS_CORRECT}}` is a variable, not a
 * password statement.
 */
const nameIsSecret = (name: string): boolean => {
    // The longest provider key is under 100 characters; a name past the bound is no variable anyone wrote, and each tail below
    // is a full scan, so the work is bounded here and the name is read as secret-shaped rather than left unchecked.
    if (name.length > MAX_PLACEHOLDER_NAME) {
        return true;
    }

    if (redactSecrets(name) !== name) {
        return true;
    }

    for (let at = name.indexOf("_"); at !== -1; at = name.indexOf("_", at + 1)) {
        const tail = name.slice(at + 1);

        if (tail.length > 0 && redactSecrets(tail) !== tail) {
            return true;
        }
    }

    return false;
};

const clean = (rawText: string): { redacted: boolean; text: string } => {
    // An unpaired surrogate (a cut emoji in a saved text) becomes U+FFFD: the JSON the computer reads cannot carry one, and it would refuse the block.
    const raw = rawText.replaceAll(UNPAIRED_SURROGATE, "\u{FFFD}");
    const stripped = raw.replaceAll(CONTROL_CHARACTERS, "");
    // Each distinct name is read once, and only when an answer needs it.
    const verdicts = new Map<string, boolean>();
    const nameSecret = (placeholder: string): boolean => {
        const name = placeholder.slice(2, -2);
        let verdict = verdicts.get(name);

        if (verdict === undefined) {
            verdict = nameIsSecret(name);
            verdicts.set(name, verdict);
        }

        return verdict;
    };
    const found: string[] = [];

    for (const controlStand of ["", " "]) {
        const base = raw.replaceAll(CONTROL_CHARACTERS, () => controlStand);

        for (const placeholderStand of ["", " "]) {
            // A quoted value of placeholders alone (`API_KEY="{{API_KEY}}"`) is no secret, but the detector reads any quoted value as one:
            // it is left out of the readings (the text keeps it).
            const reading = base.replaceAll(PLACEHOLDER_ONLY_QUOTED, "").replaceAll(PLACEHOLDER, () => placeholderStand);
            const redacted = redactSecrets(reading);

            if (redacted !== reading) {
                found.push(redacted);
            }
        }
    }

    if (found.length === 0) {
        // The readings drop every placeholder whole, so a literal secret written in the shape of a placeholder name (`{{ghp_...}}`)
        // is in none of them. A name that is itself secret-shaped is replaced here, on the control-stripped text (a control can
        // split a key inside the braces, and the placeholder only forms once it is gone).
        const named = stripped.replaceAll(PLACEHOLDER, (placeholder) => (nameSecret(placeholder) ? REDACTED : placeholder));

        return { redacted: named !== stripped, text: named };
    }

    // A secret-shaped name beside a secret a reading did find: the reading's text can still carry the name's fragments (a control
    // read as a space leaves a key split but whole), so the entry is held back rather than returned.
    for (const [placeholder] of stripped.matchAll(PLACEHOLDER)) {
        if (nameSecret(placeholder)) {
            return { redacted: true, text: REDACTED };
        }
    }

    // The readings differ only in where a stand-in stood (nothing or a space): the same secret replaced in all is no conflict.
    const [first] = found;
    const agree = found.every((text) => text.replaceAll(WHITESPACE, "") === (first ?? "").replaceAll(WHITESPACE, ""));

    return { redacted: true, text: agree ? (first ?? REDACTED) : REDACTED };
};

// The entry is scanned as a whole, from the raw title: a title redacted on its own could lose the marker that opens a block
// continuing into the text. The label reported beside it is the title scanned alone. A dash, not a colon, joins title and
// description: a colon makes two separate fields read as an assignment (`API token: OAuth2 ...`).
const autoLine = (file: RuleFile): Candidate => {
    const line = clean(`- ${oneLine(file.title)} — ${oneLine(file.description ?? "")}`);

    return { kind: "rule_list", name: clean(oneLine(file.title)).text, redacted: line.redacted, taint: false, text: line.text };
};

/**
 * Each saved pattern is scanned on its own, and then written as a quoted JSON array that no later scan touches: a scan of the finished
 * array could take its closing quote or hide a tab, and the patterns are paths the agent matches by. It is scanned raw AND in every
 * reading an entry's text is (`clean`: invisible and control characters taken out and read as a space, placeholder-only quoted values
 * left out): the readings find what a split hides, and only the raw scan finds a literal the readings exempt as a setting's value. A
 * pattern in which any of them finds a secret holds its rule back whole, since its redaction would name other files, and the pattern sent
 * is always the one saved, never a rewritten one. Format characters stay in a pattern as `\uXXXX` escapes, so it reads as saved.
 */
const escapeCharacter = (character: string): string => String.raw`\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`;

const patternList = (globs: ReadonlyArray<string>): { list: string; redacted: boolean } => {
    const redacted = globs.some((glob) => redactSecrets(glob) !== glob || clean(glob).redacted);
    // Escaped after the array is written, so each reads back (JSON.parse) as the character the project saved.
    const list = JSON.stringify(globs).replaceAll(FORMAT_CHARACTERS, (character) => escapeCharacter(character));

    return { list, redacted };
};

const wholeFile = (file: RuleFile): Candidate | undefined => {
    const title = oneLine(file.title);
    // A pattern keeps its inner spaces: a path with two in a row is a different pattern with one.
    const patterns = (file.globs ?? []).map((glob) => glob.replaceAll(LINE_BREAKS, " ").trim()).filter(Boolean);

    // A glob file with no pattern never applies in chat either.
    if (file.content.trim().length === 0 || (file.mode === "glob" && patterns.length === 0)) {
        return undefined;
    }

    // Blank lines around the text go; the first line keeps its indentation, which can be markup or code.
    const body = file.content.replace(LEADING_BLANK_LINES, "").trimEnd();
    const entry = clean(`## Rule file: ${title}\n${body}`);
    const name = clean(title).text;

    if (file.mode !== "glob") {
        return { kind: "rule_file", name, redacted: entry.redacted, taint: false, text: entry.text };
    }

    // The applicability line goes under the heading line (or after the text, when a redaction ran the heading into it).
    const { list, redacted } = patternList(patterns);

    // A pattern that was redacted no longer names the files the project saved, so it cannot stand as the rule's scope: the rule is left out.
    if (redacted) {
        return { kind: "rule_file", name, omitReason: "pattern", redacted: true, taint: false, text: entry.text };
    }

    const condition = `Applies when working on files matching: ${list}`;
    const at = entry.text.indexOf("\n");
    const text = at === -1 ? `${entry.text}\n${condition}` : `${entry.text.slice(0, at)}\n${condition}${entry.text.slice(at)}`;

    return { kind: "rule_file", name, redacted: entry.redacted, taint: false, text };
};

/** Whole files first (`always`, then `glob`), then the `auto` list's lines; each in the project's order. */
const ruleCandidates = (files: ReadonlyArray<RuleFile>): Candidate[] => {
    const whole = [...files.filter((file) => file.mode === "always"), ...files.filter((file) => file.mode === "glob")]
        .map((file) => wholeFile(file))
        .filter((candidate): candidate is Candidate => candidate !== undefined);
    // An empty `auto` file would list a name with nothing to read.
    const lines = files.filter((file) => file.mode === "auto" && file.content.trim().length > 0).map((file) => autoLine(file));

    return [...whole, ...lines];
};

const compareText = (a: string, b: string): number => {
    if (a === b) {
        return 0;
    }

    return a < b ? -1 : 1;
};

const skillCandidates = (skills: ReadonlyArray<HostContextSkill>, userId: string): Candidate[] =>
    skills
        .filter((skill) => skill.enabled && skill.userId === userId && skill.visibility !== "organization" && skill.othersWroteAt === undefined)
        .toSorted((a, b) => compareText(a.slug, b.slug))
        .map((skill) => {
            const text = [`## Skill: /${skill.slug} (${oneLine(skill.name)})`, oneLine(skill.description), skill.instructions.trim()]
                .filter(Boolean)
                .join("\n");
            const entry = clean(text);

            return {
                kind: "skill" as const,
                name: clean(`/${skill.slug}`).text,
                redacted: entry.redacted,
                taint: !NATIVE_SOURCES.has(skill.source.type),
                text: entry.text,
            };
        });

/**
 * A team note's line, scanned like every other entry: a row stored before a pattern was known is still redacted here. Signed
 * tainted although the sender wrote it: it is stored text, not what they typed now, and may have been copied from elsewhere.
 */
const teamNoteCandidate = (note: HostTeamNote): Candidate => {
    const line = clean(note.line);

    return { kind: "team_note", name: clean(oneLine(note.title)).text, redacted: line.redacted, taint: true, text: line.text };
};

/** The line that opens a run of one-line entries, sent with the first of them, so a list none of whose lines fits costs nothing. */
const LIST_HEADERS: Partial<Record<HostContextEntry["kind"], string>> = { rule_list: AUTO_LIST_HEADER, team_note: TEAM_NOTES_PREAMBLE };

const joinerFor = (first: boolean, continuesList: boolean): string => {
    if (first) {
        return "";
    }

    return continuesList ? "\n" : SEPARATOR;
};

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/**
 * Composes the guidance for one send.
 *
 * Rule files come first (`always` and `glob` whole, a `glob` file headed by its patterns; `auto` files as a list of name
 * and description), then the caller's own enabled skills (`/slug`, name, description, instruction text; `{{NAME}}`
 * placeholders stay as written), then the caller's team notes under their own preamble, one line each, so they never take
 * room from the entries above. An entry that does not fit the budget is left out whole and counted in a closing line;
 * a later, smaller one may still fit. A thread under an organization gets no skills, and rule files only from their owner.
 *
 * With `previousDigest` set, a guidance that differs is led by a replacement line, an unchanged one gives `text: ""`, and
 * an empty set gives the withdrawal once. With none set, an empty set gives `text: ""`.
 */
export const composeHostContext = async (input: HostContextInput): Promise<HostContextResult> => {
    const candidates = [
        ...(input.callerOwnsProject ? ruleCandidates(input.ruleFiles) : []),
        ...(input.organizationId ? [] : skillCandidates(input.skills, input.userId)),
        ...(input.teamNotes ?? []).map((note) => teamNoteCandidate(note)),
    ];
    // The budget leaves room for the replacement line and the closing line, so the final text always fits the cap and the
    // set chosen never depends on what was sent before.
    let left = HOST_CONTEXT_BUDGET_BYTES - jsonBytes(HOST_CONTEXT_REPLACEMENT) - jsonBytes(SEPARATOR) - CLOSING_RESERVE_BYTES;
    const sent: HostContextEntry[] = [];
    const omitted: HostContextResult["omitted"] = [];
    const parts: string[] = [];
    let tainted = false;
    let openList: HostContextEntry["kind"] | undefined;

    for (const candidate of candidates) {
        const header = LIST_HEADERS[candidate.kind];
        const continuesList = header !== undefined && openList === candidate.kind;
        const text = header === undefined || continuesList ? candidate.text : `${header}\n${candidate.text}`;
        const bytes = byteLength(text);
        // A blank line separates entries; a list line follows the previous line of its list directly.
        const joiner = joinerFor(parts.length === 0, continuesList);
        const cost = jsonBytes(text) + jsonBytes(joiner);
        const entry: HostContextEntry = { bytes, kind: candidate.kind, name: candidate.name, redacted: candidate.redacted };

        if (candidate.omitReason) {
            omitted.push({ ...entry, reason: candidate.omitReason });
            continue;
        }

        if (cost > left) {
            omitted.push({ ...entry, reason: "size" });
            continue;
        }

        left -= cost;
        parts.push(`${joiner}${text}`);
        sent.push(entry);
        openList = header === undefined ? undefined : candidate.kind;
        tainted ||= candidate.taint;
    }

    return await finish(parts, sent, omitted, tainted, input.previousDigest);
};

const finish = async (
    parts: string[],
    sent: HostContextEntry[],
    omitted: HostContextResult["omitted"],
    tainted: boolean,
    previousDigest: string | undefined,
): Promise<HostContextResult> => {
    // Nothing eligible at all: never configured, or switched off since. Entries that exist but did not fit are not this case.
    if (sent.length === 0 && omitted.length === 0) {
        if (previousDigest === undefined) {
            return { bytes: 0, digest: await sha256Hex(""), omitted, sent, tainted: false, text: "" };
        }

        const digest = await sha256Hex(HOST_CONTEXT_WITHDRAWAL);
        const text = digest === previousDigest ? "" : HOST_CONTEXT_WITHDRAWAL;

        return { bytes: byteLength(text), digest, omitted, sent, tainted: false, text };
    }

    const closing: string[] = [];

    const tooBig = omitted.filter((entry) => entry.reason === "size").length;
    const unsafePattern = omitted.length - tooBig;

    if (tooBig > 0) {
        closing.push(`${tooBig} more ${plural(tooBig, "is", "are")} in the app, not sent: size.`);
    }

    if (unsafePattern > 0) {
        closing.push(
            `${unsafePattern} rule ${plural(unsafePattern, "file is", "files are")} in the app, not sent: ${plural(unsafePattern, "its", "their")} file pattern held secret-shaped text.`,
        );
    }

    const replaced = sent.filter((entry) => entry.redacted).length;

    if (replaced > 0) {
        closing.push(`Secret-shaped text was replaced in ${replaced} sent ${plural(replaced, "entry", "entries")}.`);
    }

    const body = [parts.join(""), closing.join(" ")].filter(Boolean).join(SEPARATOR);
    const digest = await sha256Hex(body);
    let text = body;

    if (digest === previousDigest) {
        text = "";
    } else if (previousDigest !== undefined) {
        text = `${HOST_CONTEXT_REPLACEMENT}${SEPARATOR}${body}`;
    }

    return { bytes: byteLength(text), digest, omitted, sent, tainted, text };
};
