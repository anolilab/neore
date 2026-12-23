/**
 * The one place a team note's text is checked, for every create and update: what is stored is what the author saw.
 *
 * A teammate's text enters another person's run, so a hidden character is refused at the door: the Unicode tag block, variation
 * selectors, zero-width, joiner and bidirectional controls are removed (they hide instructions from a reviewer's eye), and any
 * other control character is refused. A secret is REFUSED, never redacted: saving an edit the author never saw would hide the
 * change. Text that holds the block's own frame is refused, so a note cannot close or fake it.
 */
import { LunoraError } from "lunorash/server";

import { containsSecret } from "../lib/secret-redaction";
import { NOTE_BODY_MAX_BYTES, NOTE_TITLE_MAX_BYTES, NOTE_WHY_MAX_BYTES, PROJECT_NOTE_REFUSALS, type ProjectNoteRefusal } from "./limits";

/**
 * Characters that show nothing and can carry text a reader does not see, as code point ranges: a combining character in a literal
 * class reads as a misleading one, so the class is built from escapes.
 */
const HIDDEN_RANGES: ReadonlyArray<string> = [
    "ad",
    "34f",
    "61c",
    "115f-1160",
    "180e",
    "200b-200f",
    "202a-202e",
    "2060-2064",
    "2066-2069",
    "3164",
    "fe00-fe0f",
    "feff",
    "ffa0",
    "e0000-e007f",
    "e0100-e01ef",
];

const HIDDEN_CHARACTERS = new RegExp(`[${HIDDEN_RANGES.map((range) => range.replaceAll(/[\da-f]+/gu, (code) => String.raw`\u{${code}}`)).join("")}]`, "gu");

const LINE_SEPARATORS = /[\u{2028}\u{2029}]/gu;
const CARRIAGE_RETURN_LINE_FEED = /\r\n/gu;
const CONTROL_CHARACTER = /\p{Cc}/u;
const ALLOWED_IN_BODY = /[\n\t]/gu;
const PLAIN_WHITESPACE: ReadonlySet<string> = new Set([" ", "\t", "\n"]);

/** What the block's own frame looks like once case, spaces, underscores and hyphens are gone: a note that holds it could close or spoof the block. */
const FRAME_MARKERS = ["<teamnotes", "</teamnotes", "teamnotes:"] as const;
const FRAME_FILLER = /[\s_-]+/gu;

const holdsFrameText = (text: string): boolean => {
    const squashed = text.toLowerCase().replaceAll(FRAME_FILLER, "");

    return FRAME_MARKERS.some((marker) => squashed.includes(marker));
};

const encoder = new TextEncoder();

/** The UTF-8 bytes of `text`. */
export const byteLength = (text: string): number => encoder.encode(text).length;

/** A refusal a form can word as its own check: `data.code` names the rule, `data.field` the field. */
export const noteRefusal = (code: ProjectNoteRefusal, message: string, field?: string): LunoraError =>
    new LunoraError("BAD_REQUEST", message, { data: { code, ...(field !== undefined && { field }) } });

/** `text` without hidden characters and its line breaks normalised, not yet trimmed. */
const normalised = (text: string): string =>
    text.replaceAll(CARRIAGE_RETURN_LINE_FEED, "\n").replaceAll(LINE_SEPARATORS, "\n").replaceAll(HIDDEN_CHARACTERS, "");

/** `text` without hidden characters, its line breaks normalised, trimmed: what a reader and the model see. */
export const withoutHiddenCharacters = (text: string): string => normalised(text).trim();

interface FieldRules {
    field: string;
    maxBytes: number;
    missing: ProjectNoteRefusal;
    multiline: boolean;
    tooLong: ProjectNoteRefusal;
}

const TITLE: FieldRules = {
    field: "title",
    maxBytes: NOTE_TITLE_MAX_BYTES,
    missing: PROJECT_NOTE_REFUSALS.TITLE_MISSING,
    multiline: false,
    tooLong: PROJECT_NOTE_REFUSALS.TITLE_TOO_LONG,
};
const BODY: FieldRules = {
    field: "body",
    maxBytes: NOTE_BODY_MAX_BYTES,
    missing: PROJECT_NOTE_REFUSALS.BODY_MISSING,
    multiline: true,
    tooLong: PROJECT_NOTE_REFUSALS.BODY_TOO_LONG,
};
const WHY: FieldRules = {
    field: "why",
    maxBytes: NOTE_WHY_MAX_BYTES,
    missing: PROJECT_NOTE_REFUSALS.WHY_MISSING,
    multiline: true,
    tooLong: PROJECT_NOTE_REFUSALS.WHY_TOO_LONG,
};

/** What one write found while checking: counts only, never text. */
export interface NoteTextFindings {
    /** The field a secret was found in, if one was. */
    secretIn?: string;
}

/** `text` without its leading and trailing spaces, tabs and line breaks: the whitespace a note may hold, which a control check lets through. */
const trimPlain = (text: string): string => {
    let start = 0;
    let end = text.length;

    while (start < end && PLAIN_WHITESPACE.has(text[start]!)) {
        start += 1;
    }

    while (end > start && PLAIN_WHITESPACE.has(text[end - 1]!)) {
        end -= 1;
    }

    return text.slice(start, end);
};

const checkField = (raw: string, rules: FieldRules, findings: NoteTextFindings): string => {
    // The controls are looked for after the hidden characters and line breaks are normalised and before the edges are trimmed, so a
    // vertical tab or a form feed is refused at an end as it is inside: `trim` would otherwise drop it unseen.
    const plain = trimPlain(normalised(raw));

    if (plain === "") {
        throw noteRefusal(rules.missing, `The ${rules.field} is empty.`, rules.field);
    }

    if (CONTROL_CHARACTER.test(rules.multiline ? plain.replaceAll(ALLOWED_IN_BODY, "") : plain)) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.CONTROL_CHARACTERS, `The ${rules.field} holds a control character.`, rules.field);
    }

    const text = plain.trim();

    if (text === "") {
        throw noteRefusal(rules.missing, `The ${rules.field} is empty.`, rules.field);
    }

    if (byteLength(text) > rules.maxBytes) {
        throw noteRefusal(rules.tooLong, `The ${rules.field} is longer than ${String(rules.maxBytes)} bytes.`, rules.field);
    }

    if (holdsFrameText(text)) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.FRAME_TEXT, `The ${rules.field} holds the wording that frames team notes.`, rules.field);
    }

    if (containsSecret(text)) {
        findings.secretIn = rules.field;

        throw noteRefusal(PROJECT_NOTE_REFUSALS.SECRET, `The ${rules.field} looks like it holds a secret. Remove it and save again.`, rules.field);
    }

    return text;
};

/** A note's title and body, or a decision's title, what was decided and why, checked and cleaned. Throws {@link noteRefusal}. */
export const checkNoteText = (
    input: { body: string; title: string; why?: string },
    findings: NoteTextFindings = {},
): { body: string; title: string; why?: string } => {
    const title = checkField(input.title, TITLE, findings);
    const body = checkField(input.body, BODY, findings);

    return input.why === undefined ? { body, title } : { body, title, why: checkField(input.why, WHY, findings) };
};

/**
 * Checks the text as {@link checkNoteText} does, and logs one `project_notes.secret_redaction` event when a secret was refused: the field and the
 * project, never the text.
 */
export const checkNoteTextLogged = (
    log: { event: (name: string, fields: Record<string, unknown>) => void },
    projectId: string,
    input: { body: string; title: string; why?: string },
): { body: string; title: string; why?: string } => {
    const findings: NoteTextFindings = {};

    try {
        return checkNoteText(input, findings);
    } catch (error) {
        if (findings.secretIn !== undefined) {
            log.event("project_notes.secret_redaction", { field: findings.secretIn, path: "refused", projectId });
        }

        throw error;
    }
};

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** `YYYY-MM-DD` of an epoch time, in UTC. */
export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Whether `value` is a real calendar day that is not after `today`. */
export const isDecidedOn = (value: string, today: string): boolean => {
    const parts = DAY.exec(value);

    if (parts === null) {
        return false;
    }

    const date = new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])));

    return date.toISOString().slice(0, 10) === value && value <= today;
};
