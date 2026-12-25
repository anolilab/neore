/**
 * A form question from a coding agent (`elicitation/create`, form mode) and the person's answer to it.
 *
 * The agent's form becomes a list of fields of the shapes the core and the backend know (`HostQuestionField`): ids of our own
 * (`f0`, `f1`, ...), never the agent's keys, and choices as indexes. The map back (`FormMapping.toContent`) is kept here and
 * never leaves this process. A form this host cannot pose as it is, or that asks for a secret, is answered at once and never
 * shown: the agent hears `cancel` for the first and `decline` for the second.
 *
 * The limits below are pinned to the core's (`packages/device-core/src/acp_question.rs`) by `question.limits.test.ts`.
 */

import { containsSecret } from "@neore/ai/utils";

/**
 * One side of a limit pinned on both sides: the core's twin is `acp_question.rs` (same names, in Rust's case). Every cap is in UTF-16 code units
 * (`.length`), because the backend's validators count that way; only an agent's own `minLength`/`maxLength` count code points, as JSON Schema says.
 */
export const QUESTION_LIMITS = {
    choices: 50,
    description: 500,
    fields: 10,
    label: 200,
    message: 2000,
    textAnswer: 4000,
} as const;

/** How long the core lets a question wait before it tells the agent the question expired (`WAIT` in `acp_question.rs`). */
export const QUESTION_WAIT_MS = 30 * 60_000;

/** How much of one key, title or description is searched for a secret's name. */
const MAX_SCANNED = 20_000;

/** How many properties of a form are even looked at: more is not a form for a person. */
const MAX_PROPERTIES = 50;

export type QuestionKind = "boolean" | "choice" | "integer" | "multi_choice" | "number" | "text";
export type QuestionFormat = "date" | "date-time" | "email" | "uri";
export type AnswerValue = boolean | number | number[] | string;

export interface HostQuestionField {
    choices?: string[];
    default?: AnswerValue;
    description?: string;
    format?: QuestionFormat;
    id: string;
    kind: QuestionKind;
    label: string;
    max?: number;
    min?: number;
    required: boolean;
}

export interface HostAnswer {
    id: string;
    value: AnswerValue;
}

/** What the agent's `accept` carries: its own keys, with the values the form named. */
export type AgentContent = Record<string, boolean | number | string | string[]>;

export type FormMapping =
    | { fields: HostQuestionField[]; kind: "ready"; message: string; toContent: (answers: HostAnswer[]) => AgentContent }
    | { kind: "refused"; labels: string[]; message: string; reason: "secret" }
    | { kind: "refused"; message: string; reason: "unsupported" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// ─── Text the person reads ─────────────────────────────────────────────────

/** Control characters, and the characters that reorder what follows them on screen. */
// eslint-disable-next-line no-control-regex -- the point is to strip them
const CONTROL = /[\u{0}-\u{8}\v\f\u{E}-\u{1F}\u{7F}-\u{9F}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{FEFF}]/gu;
// eslint-disable-next-line no-control-regex -- the point is to strip them
const CONTROL_AND_BREAKS = /[\u{0}-\u{1F}\u{7F}-\u{9F}\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{FEFF}]/gu;

/** `text` cut to `max` UTF-16 code units, the last of them an ellipsis when it was cut; a surrogate pair is never split. */
export const cutText = (text: string, max: number): string => {
    if (text.length <= max) {
        return text;
    }

    let end = Math.max(max - 1, 0);

    // A code point past the first plane starts at `end - 1`: its pair would be cut in two, so it goes whole.
    if (end > 0 && (text.codePointAt(end - 1) ?? 0) > 0xff_ff) {
        end -= 1;
    }

    return `${text.slice(0, end)}…`;
};

/**
 * A one-line label: the value of the user's variables masked, control characters (line breaks too) made spaces, cut. A value that an invisible
 * character splits is whole only with the characters taken out, and the label then reads that way, as the two readings of a secret's name do.
 */
const lineOf = (text: string, scrub: (text: string) => string, max: number): string => {
    const oneLine = (cleaned: string): string => cleaned.replaceAll(/\s+/gu, " ").trim();
    const whole = scrub(text);
    const joined = text.replaceAll(CONTROL_AND_BREAKS, "");
    const masked = scrub(joined);
    const spaced = scrub(oneLine(whole.replaceAll(CONTROL_AND_BREAKS, " ")));

    return cutText(whole === text && masked !== joined ? oneLine(masked) : spaced, max);
};

/** A paragraph: control characters taken out (a line break and a tab stay), the value of the user's variables masked (before and after, as in `lineOf`), cut. */
const paragraphOf = (text: string, scrub: (text: string) => string, max: number): string => cutText(scrub(scrub(text).replaceAll(CONTROL, "").trim()), max);

/** A label the backend takes (at least one character): the title as a line, else the key as one, else "Question". */
const labelOf = (title: string | undefined, key: string, scrub: (text: string) => string): string =>
    (title === undefined ? "" : lineOf(title, scrub, QUESTION_LIMITS.label)) || lineOf(key, scrub, QUESTION_LIMITS.label) || "Question";

// ─── Secrets ───────────────────────────────────────────────────────────────

/**
 * Words that mean a secret is being asked for. Judged on whole words of the key, title or description, after camelCase, `_`, `-` and `.`
 * are made spaces, so `apiKey`, `api_key` and "API key" are one thing. Judged either way, on purpose:
 * - "keyboard", "tokenizer", "author", "pinned", "passenger", "secretary", "monkey" are not secrets (a word, not a part of one);
 * - "design tokens", "token budget", "a pin on the map" and "secret santa" ARE refused: the cost of a wrongly declined form is a
 *   question the agent asks in words, the cost of a missed secret is a secret typed into a chat.
 */
const PIN_WORDS = [/\bpins?\b/u, /\bpass ?codes?\b/u, /\b(?:otp|totp)\b/u, /\bone ?time (?:pass ?words?|pass ?codes?|codes?|pins?)\b/u, /\b(?:verification|confirmation|sms) ?codes?\b/u] as const;

const SECRET_WORDS = [
    /\b(?:pass ?words?|passwd|pwd|pass ?phrases?|pass ?codes?)\b/u,
    /\bsecrets?\b/u,
    /\btokens?\b/u,
    /\b(?:api|access|private|secret|signing|encryption|auth|ssh|license|licence) ?keys?\b/u,
    /\bcredentials?\b/u,
    /\bpins?\b/u,
    /\b(?:otp|totp|2 ?fa|mfa)\b/u,
    /\bone ?time (?:pass ?words?|pass ?codes?|codes?|pins?)\b/u,
    /\b(?:verification|security|confirmation|authentication|auth|login|sms|backup|recovery|2 ?fa|mfa) ?codes?\b/u,
    /\b(?:seed|recovery|mnemonic) ?phrases?\b/u,
    /\bconnection ?strings?\b/u,
    /\b(?:database|db|redis|mongo|mongodb|postgres|mysql|amqp|broker) ?urls?\b/u,
    /\bdsn\b/u,
] as const;

/** A word that ENDS in a secret's name is one joined (`clientsecret`, `authtoken`, `dbpassword`, `githubtoken`); one that only contains it is not (`tokenizer`). */
const JOINED_ENDINGS = new RegExp(`(?:${["secret", "password", "passwd", "passphrase", "token", "credential", "apikey", "privatekey", "accesskey", "secretkey", "connectionstring", "databaseurl"].join("|")})s?$`, "u");
/** And a few that are a secret at the start of a word (`passwordhash`). */
const JOINED_STARTS = new RegExp(`^(?:${["password", "passphrase", "apikey", "privatekey", "accesskey", "secretkey"].join("|")})`, "u");

/** Words before which a message asks for something: "paste", "enter", "what is" ... */
const ASKS = "(?:paste|enter|type|input|provide|give|share|send|supply|what(?:'s| is| are)|need|needs)";
const ASKED_SECRET = new RegExp(String.raw`\b${ASKS}\b(?:\s+\S+){0,4}?\s+(?:${SECRET_WORDS.map((word) => word.source.replaceAll(String.raw`\b`, "")).join("|")})\b`, "u");

const normalised = (text: string): string =>
    text
        // Lookarounds, so no pass over the text backs up: a camelCase or acronym boundary, and a number beside a word, each become a space.
        .replaceAll(/(?<=[a-z\d])(?=[A-Z])/gu, " ")
        .replaceAll(/(?<=[A-Z])(?=[A-Z][a-z])/gu, " ")
        // A number beside a word is a separator (a word with a 2 behind it), except in `2fa`, which is one word and is searched for as `2 ?fa`.
        .replaceAll(/(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Za-z])/gu, " ")
        .replaceAll(/[_\-.\s]+/gu, " ")
        .toLowerCase();

/** The text as it would be read, in the two ways an invisible character may be meant: taken out, or a break. */
const readings = (text: string): string[] => {
    const plain = (text.length > MAX_SCANNED ? text.slice(0, MAX_SCANNED) : text).normalize("NFKC");

    return [plain.replaceAll(CONTROL_AND_BREAKS, ""), plain.replaceAll(CONTROL_AND_BREAKS, " ")].map((candidate) => normalised(candidate));
};

interface Names {
    /** The text is a field's KEY: `github_pat`, a personal access token abbreviated, is only a name there. */
    key?: boolean;
    /** Only a PIN or a one-time code is a secret (a number field). */
    pinOnly?: boolean;
}

/**
 * Whether `text` (a key, a title, a description) names a secret. Searched as it would be read: full-width and other compatibility forms made
 * plain, and the control and invisible characters the person never sees taken out (`pass\u200Bword` is "password") or read as a break
 * (`pass\u200B word`), each tried. Names joined (`clientsecret`) or abbreviated (`github_pat`, `dsn`) count.
 */
export const mentionsSecret = (text: string, names: Names = {}): boolean =>
    readings(text).some((words) => {
        if (names.pinOnly === true) {
            return PIN_WORDS.some((word) => word.test(words));
        }

        const parts = words.split(" ");

        return (
            SECRET_WORDS.some((word) => word.test(words)) ||
            parts.some((part) => JOINED_ENDINGS.test(part) || JOINED_STARTS.test(part)) ||
            (names.key === true && parts.length > 1 && parts.at(-1) === "pat")
        );
    });

const ABOUT_HANDLING = /^\W*(?:where|how|when|why|whether)\b/u;

/** Whether `text` holds a value that is itself shaped like a credential (a provider key, a JWT, a private key block), read as `readings` does but with its case kept. */
const holdsSecretValue = (text: string): boolean => {
    const plain = (text.length > MAX_SCANNED ? text.slice(0, MAX_SCANNED) : text).normalize("NFKC");

    return [plain.replaceAll(CONTROL_AND_BREAKS, ""), plain.replaceAll(CONTROL_AND_BREAKS, " ")].some((candidate) => containsSecret(candidate));
};

/**
 * Whether a title or a description names a secret: it asks for one, or it is a name (a noun phrase such as "Your API key"). A question about where
 * or how one is handled ("Where should the token be stored?") names it without asking for it, unless it holds a value that is a secret itself.
 */
const namesSecretInSentence = (words: string, names: Names): boolean =>
    asksForSecret(words) || ((!ABOUT_HANDLING.test(readings(words)[0] ?? "") || holdsSecretValue(words)) && mentionsSecret(words, names));

/** Whether a sentence ASKS for a secret ("Paste your GitHub token"); one that only mentions it ("Where should the token be stored?") does not. */
export const asksForSecret = (text: string): boolean => readings(text).some((words) => ASKED_SECRET.test(words));

const metaKeysOf = (value: unknown): string[] => {
    // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
    const meta = isRecord(value) ? value._meta : undefined;

    return isRecord(meta) ? Object.keys(meta) : [];
};

// ─── The light checks of a text's format (the same table in the core: `tests/common/question_formats.json`) ───

const DIGITS = /^\d+$/u;
const SCHEME = /^[a-z][a-z0-9+.-]*$/iu;
const WHITESPACE_OR_CONTROL = /[\s\p{Cc}]/u;
const DATE_TIME_SEPARATOR = /T/iu;
const ZULU = /Z$/iu;
const WITH_OFFSET = /^(?<clock>.*)[+-](?<hours>\d{2}):(?<minutes>\d{2})$/u;
const CLOCK = /^(?<h>\d{2}):(?<m>\d{2})(?::(?<s>\d{2})(?<fraction>\.\d+)?)?$/u;

const digits = (value: string, length: number): number | undefined => (value.length === length && DIGITS.test(value) ? Number(value) : undefined);

const dateFits = (value: string): boolean => {
    const [year, month, day, extra] = value.split("-", 4);

    if (year === undefined || month === undefined || day === undefined || extra !== undefined) {
        return false;
    }

    const y = digits(year, 4);
    const m = digits(month, 2);
    const d = digits(day, 2);

    if (y === undefined || m === undefined || d === undefined || m < 1 || m > 12) {
        return false;
    }

    const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;

    return d >= 1 && d <= days;
};

const dateTimeFits = (value: string): boolean => {
    const split = value.search(DATE_TIME_SEPARATOR);

    if (split === -1 || !dateFits(value.slice(0, split))) {
        return false;
    }

    const time = value.slice(split + 1);
    const zone = ZULU.test(time) ? { clock: time.slice(0, -1) } : WITH_OFFSET.exec(time)?.groups;

    if (zone === undefined) {
        return false;
    }

    const { clock, hours, minutes } = zone as { clock: string; hours?: string; minutes?: string };

    if (hours !== undefined && (Number(hours) > 23 || Number(minutes) > 59)) {
        return false;
    }

    const match = CLOCK.exec(clock)?.groups;

    if (match === undefined) {
        return false;
    }

    const { fraction, h, m, s } = match as { fraction?: string; h: string; m: string; s?: string };

    return Number(h) <= 23 && Number(m) <= 59 && (s === undefined || Number(s) <= 60) && (fraction === undefined || s !== undefined);
};

const emailFits = (value: string): boolean => {
    const at = value.indexOf("@");

    if (at < 1 || WHITESPACE_OR_CONTROL.test(value)) {
        return false;
    }

    const domain = value.slice(at + 1);
    const dot = domain.indexOf(".");

    return !domain.includes("@") && dot > 0 && dot < domain.length - 1 && !domain.endsWith(".");
};

const uriFits = (value: string): boolean => {
    const colon = value.indexOf(":");

    return colon > 0 && SCHEME.test(value.slice(0, colon)) && colon < value.length - 1 && !WHITESPACE_OR_CONTROL.test(value);
};

/** The same light check the core makes of a text answer of this format (`acp_question.rs`). */
export const fitsFormat = (format: QuestionFormat, value: string): boolean => {
    switch (format) {
        case "date": {
            return dateFits(value);
        }
        case "date-time": {
            return dateTimeFits(value);
        }
        case "email": {
            return emailFits(value);
        }
        default: {
            return uriFits(value);
        }
    }
};

// ─── The form ──────────────────────────────────────────────────────────────

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/**
 * A schema object with every member that is `null` read as absent: the protocol's types allow `null` for each optional member, and an agent
 * that sends `enum: null` means no enum. Own keys only, so a key such as `__proto__` stays a key.
 */
const withoutNulls = (value: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(value).filter(([, member]) => member !== null));

const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

/** A bound that is given and is a whole count of at least zero; anything else is no bound. */
const count = (value: unknown): number | undefined => {
    const number = finite(value);

    return number === undefined || number < 0 ? undefined : Math.floor(number);
};

/** Whether `min` and `max`, as far as they are given, can both be met. */
const inOrder = (min: number | undefined, max: number | undefined): boolean => min === undefined || max === undefined || min <= max;

interface Choice {
    /** What the agent sends back for this choice. */
    const: string;
    label: string;
}

/** Labels made distinct: a repeated one gets " (2)", " (3)" ...; two different values whose labels only meet because they were cut are refused. */
const distinctLabels = (entries: { cut: string; full: string }[]): string[] | undefined => {
    const seen = new Map<string, string>();
    const used = new Set<string>();
    const labels: string[] = [];

    for (const entry of entries) {
        const earlier = seen.get(entry.cut);

        // The same words twice is two choices with one name: told apart by a number. A cut that made two different texts one is ambiguous.
        if (earlier !== undefined && earlier !== entry.full) {
            return undefined;
        }

        seen.set(entry.cut, entry.full);

        let label = entry.cut;
        let number = 2;

        while (used.has(label)) {
            const suffix = ` (${String(number)})`;

            label = `${cutText(entry.cut, QUESTION_LIMITS.label - suffix.length)}${suffix}`;
            number += 1;
        }

        used.add(label);
        labels.push(label);
    }

    return labels;
};

/** The constant and the title an enum entry stands for: the string itself, or the `const` and `title` of an option. */
const optionOf = (entry: unknown): { title: unknown; value: unknown } => {
    if (isRecord(entry)) {
        return { title: entry.title, value: entry.const };
    }

    return { title: undefined, value: entry };
};

const choiceEntries = (list: unknown, scrub: (text: string) => string): Choice[] | undefined => {
    if (!Array.isArray(list) || list.length === 0 || list.length > QUESTION_LIMITS.choices) {
        return undefined;
    }

    const consts = new Set<string>();
    const entries: { const: string; cut: string; full: string }[] = [];

    for (const entry of list as unknown[]) {
        const { title, value } = optionOf(entry);

        if (typeof value !== "string" || consts.has(value)) {
            return undefined;
        }

        consts.add(value);

        const titled = typeof title === "string" ? lineOf(title, scrub, Number.MAX_SAFE_INTEGER) : "";
        const full = titled === "" ? lineOf(value, scrub, Number.MAX_SAFE_INTEGER) : titled;

        if (full === "") {
            return undefined;
        }

        entries.push({ const: value, cut: cutText(full, QUESTION_LIMITS.label), full });
    }

    const labels = distinctLabels(entries);

    return labels === undefined
        ? undefined
        : entries.map((entry, index) => {
              return { const: entry.const, label: labels[index] as string };
          });
};

interface Posed {
    /** The agent's constants, in the order of `field.choices`. */
    consts?: string[];
    field: HostQuestionField;
    key: string;
}

/** The bounds of a number: given, finite and in order. `false` for a bound pair that cannot be met. */
const rangeOf = (property: Record<string, unknown>): false | { max?: number; min?: number } => {
    const min = finite(property.minimum);
    const max = finite(property.maximum);

    if (!inOrder(min, max)) {
        return false;
    }

    return { ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
};

interface Context {
    description: string | undefined;
    id: string;
    key: string;
    label: string;
    required: boolean;
    scrub: (text: string) => string;
}

const base = (context: Context, kind: QuestionKind): HostQuestionField => {
    return {
        id: context.id,
        kind,
        label: context.label,
        required: context.required,
        ...(context.description !== undefined && context.description !== "" && { description: context.description }),
    };
};

const FORMATS = new Set<unknown>(["date", "date-time", "email", "uri"]);

const textField = (context: Context, property: Record<string, unknown>): Posed | undefined => {
    const min = count(property.minLength);
    const max = count(property.maxLength);

    // No answer can fit: bounds that cross, a minimum past the longest answer, or a required text that may have no characters.
    if ((max === 0 && context.required) || (min !== undefined && min > QUESTION_LIMITS.textAnswer) || !inOrder(min, max)) {
        return undefined;
    }

    const { default: given, format } = property;
    const known = FORMATS.has(format) ? (format as QuestionFormat) : undefined;
    // A default the person would see is shown as it stands, and must be an answer the core would take: within the bounds and the format, with no
    // control character and no masked value. One that is not is left out, on the wire as in the window.
    const standing =
        typeof given === "string" && given.length <= QUESTION_LIMITS.textAnswer && context.scrub(given).replaceAll(CONTROL, "") === given ? given : undefined;
    const fits =
        standing !== undefined &&
        [...standing].length >= (min ?? 0) &&
        [...standing].length <= (max ?? Number.MAX_SAFE_INTEGER) &&
        (known === undefined || standing === "" || fitsFormat(known, standing));

    return {
        field: {
            ...base(context, "text"),
            ...(min !== undefined && min > 0 && { min }),
            ...(max !== undefined && { max: Math.min(max, QUESTION_LIMITS.textAnswer) }),
            ...(known !== undefined && { format: known }),
            ...(fits && { default: standing }),
        },
        key: context.key,
    };
};

const numberField = (context: Context, property: Record<string, unknown>, whole: boolean): Posed | undefined => {
    const range = rangeOf(property);

    // No answer can fit: bounds that cross, or whole numbers wanted between two that hold none.
    if (range === false || (whole && range.min !== undefined && range.max !== undefined && Math.ceil(range.min) > Math.floor(range.max))) {
        return undefined;
    }

    const standing = finite(property.default);
    const fits = standing !== undefined && (!whole || Number.isSafeInteger(standing)) && standing >= (range.min ?? -Infinity) && standing <= (range.max ?? Infinity);

    return {
        field: {
            ...base(context, whole ? "integer" : "number"),
            ...range,
            ...(fits && { default: standing }),
        },
        key: context.key,
    };
};

const choiceField = (context: Context, property: Record<string, unknown>): Posed | undefined => {
    const choices = choiceEntries(property.oneOf === undefined ? property.enum : property.oneOf, context.scrub);

    if (choices === undefined) {
        return undefined;
    }

    const at = choices.findIndex((choice) => choice.const === property.default);

    return {
        consts: choices.map((choice) => choice.const),
        field: {
            ...base(context, "choice"),
            choices: choices.map((choice) => choice.label),
            ...(at !== -1 && { default: [at] }),
        },
        key: context.key,
    };
};

/** The agent's default of a multiple choice as indexes, when every constant it names is one of the choices, each once. */
const defaultPicks = (given: unknown, consts: string[]): number[] | undefined => {
    if (!Array.isArray(given) || given.length === 0) {
        return undefined;
    }

    const picks = (given as unknown[]).map((value) => consts.indexOf(value as string));

    return !picks.includes(-1) && new Set(picks).size === picks.length ? picks : undefined;
};

const multiChoiceField = (context: Context, property: Record<string, unknown>): Posed | undefined => {
    if (!isRecord(property.items)) {
        return undefined;
    }

    const items = withoutNulls(property.items);
    const choices = choiceEntries(items.anyOf === undefined ? items.enum : items.anyOf, context.scrub);
    const min = count(property.minItems);
    const max = count(property.maxItems);

    // No answer can fit: bounds that cross, more picks wanted than there are choices, or a required field that may have no pick.
    if (choices === undefined || (max === 0 && context.required) || (min ?? 0) > choices.length || !inOrder(min, max)) {
        return undefined;
    }

    const consts = choices.map((choice) => choice.const);
    const picks = defaultPicks(property.default, consts);
    // The number of picks is bounded like an answer's: a default outside the bounds is left out.
    const standing = picks !== undefined && picks.length >= (min ?? 0) && picks.length <= (max ?? Infinity) ? picks : undefined;

    return {
        consts,
        field: {
            ...base(context, "multi_choice"),
            choices: choices.map((choice) => choice.label),
            ...(min !== undefined && min > 0 && { min }),
            ...(max !== undefined && { max }),
            ...(standing !== undefined && { default: standing }),
        },
        key: context.key,
    };
};

/** What a property of a type this host does not know is: not posed, and not a reason to refuse the form unless the agent needs it. */
const UNKNOWN = "unknown";

/** The kind of field a property is, or `undefined` for a type this host does not know. */
const kindOf = (property: Record<string, unknown>): QuestionKind | undefined => {
    switch (property.type) {
        case "array": {
            return "multi_choice";
        }
        case "boolean":
        case "integer":
        case "number": {
            return property.type;
        }
        case "string": {
            return property.enum === undefined && property.oneOf === undefined ? "text" : "choice";
        }
        default: {
            return undefined;
        }
    }
};

/** One property as a field; `undefined` when a type it knows cannot be posed as it is (the form is refused); {@link UNKNOWN} for a type it does not know. */
const poseProperty = (context: Context, property: Record<string, unknown>): Posed | typeof UNKNOWN | undefined => {
    switch (kindOf(property)) {
        case "boolean": {
            return {
                field: { ...base(context, "boolean"), ...(typeof property.default === "boolean" && { default: property.default }) },
                key: context.key,
            };
        }
        case "choice": {
            return choiceField(context, property);
        }
        case "integer": {
            return numberField(context, property, true);
        }
        case "multi_choice": {
            return multiChoiceField(context, property);
        }
        case "number": {
            return numberField(context, property, false);
        }
        case "text": {
            return textField(context, property);
        }
        default: {
            return UNKNOWN;
        }
    }
};

/** What one answer says to the agent, or `undefined` when it is not an answer to the field it names (an optional text left empty included). */
const contentValue = (posed: Posed, value: HostAnswer["value"]): AgentContent[string] | undefined => {
    const { consts } = posed;

    switch (posed.field.kind) {
        case "boolean": {
            return typeof value === "boolean" ? value : undefined;
        }
        case "choice": {
            return Array.isArray(value) && value.length === 1 ? consts?.[value[0] as number] : undefined;
        }
        case "integer":
        case "number": {
            return typeof value === "number" ? value : undefined;
        }
        case "multi_choice": {
            if (consts === undefined || !Array.isArray(value)) {
                return undefined;
            }

            return value.every((pick) => consts[pick] !== undefined) ? value.map((pick) => consts[pick] as string) : undefined;
        }
        default: {
            // An optional text left empty is not an answer.
            return typeof value === "string" && value !== "" ? value : undefined;
        }
    }
};

/** The agent's `content`, built with no prototype, so a key such as `__proto__` is only a key. */
const contentOf = (poses: Posed[], answers: HostAnswer[]): AgentContent => {
    const content: AgentContent = Object.create(null) as AgentContent;

    for (const answer of answers) {
        const posed = poses.find((candidate) => candidate.field.id === answer.id);
        const value = posed === undefined ? undefined : contentValue(posed, answer.value);

        if (posed !== undefined && value !== undefined) {
            content[posed.key] = value;
        }
    }

    return content;
};

/** The kinds whose answers are the agent's own options: never judged for a secret. */
const NEVER_JUDGED = new Set<QuestionKind | undefined>(["boolean", "choice", "multi_choice"]);

/**
 * The labels of the fields (or, with none, of the form) that ask for a secret. Only a field that can carry one is judged: a text by every secret
 * word of its key, title, description and meta keys, a number by a PIN or a one-time code, and a choice, a multiple choice and a yes or no never
 * (their answers are the agent's own options). The message and the form's own title and description count only where they ASK for one
 * ("Paste your GitHub token"), and only when the form has a text field to paste it in.
 */
const secretLabels = (message: string, schema: Record<string, unknown>, properties: Record<string, Record<string, unknown>>, scrub: (text: string) => string): string[] => {
    const labels: string[] = [];
    let hasText = false;

    for (const [key, property] of Object.entries(properties)) {
        const kind = kindOf(property);
        const title = text(property.title);
        const names = { pinOnly: kind === "integer" || kind === "number" };

        hasText ||= kind === "text";

        if (NEVER_JUDGED.has(kind)) {
            continue;
        }

        const named =
            [title, text(property.description)].some((words) => words !== undefined && namesSecretInSentence(words, names)) ||
            metaKeysOf(property).some((word) => mentionsSecret(word, names));

        if (named || mentionsSecret(key, { ...names, key: true })) {
            labels.push(labelOf(title, key, scrub));
        }
    }

    if (hasText && labels.length === 0) {
        const asked = [message, text(schema.title), text(schema.description)].some((word) => word !== undefined && asksForSecret(word));

        if (asked || metaKeysOf(schema).some((word) => mentionsSecret(word))) {
            labels.push(labelOf(text(schema.title), "Question", scrub));
        }
    }

    return labels.slice(0, QUESTION_LIMITS.fields);
};

/** The properties as fields, in the form's order; `undefined` when one cannot be posed (a type it knows but cannot pose, or an unknown one the agent needs). An unknown optional one is left out. */
const poseAll = (properties: Record<string, Record<string, unknown>>, required: ReadonlySet<string>, scrub: (text: string) => string): Posed[] | undefined => {
    const poses: Posed[] = [];

    for (const [key, property] of Object.entries(properties)) {
        const description = text(property.description);
        const posed = poseProperty(
            {
                description: description === undefined ? undefined : paragraphOf(description, scrub, QUESTION_LIMITS.description),
                id: `f${String(poses.length)}`,
                key,
                label: labelOf(text(property.title), key, scrub),
                required: required.has(key),
                scrub,
            },
            property,
        );

        if (posed === undefined || (posed === UNKNOWN && required.has(key))) {
            return undefined;
        }

        // An optional field of a type this host does not know is left out; the agent copes with an answer that lacks it.
        if (posed !== UNKNOWN) {
            poses.push(posed);
        }
    }

    return poses;
};

/**
 * The form of an `elicitation/create` request (`requestedSchema` and `message`) as fields. `scrub` masks the values of the user's variables
 * in everything that is shown. Never throws: a malformed form is `unsupported`.
 */
export const mapForm = (params: Record<string, unknown>, scrub: (text: string) => string): FormMapping => {
    const message = paragraphOf(typeof params.message === "string" ? params.message : "", scrub, QUESTION_LIMITS.message);
    const unsupported: FormMapping = { kind: "refused", message, reason: "unsupported" };
    const schema = params.requestedSchema;

    if (!isRecord(schema) || (schema.type !== undefined && schema.type !== null && schema.type !== "object")) {
        return unsupported;
    }

    const properties = schema.properties ?? {};
    const requiredList = schema.required ?? [];

    if (!isRecord(properties) || !Array.isArray(requiredList) || (requiredList as unknown[]).some((name) => typeof name !== "string")) {
        return unsupported;
    }

    // Own keys only: a form that spells `__proto__` or `constructor` has a property of that name and nothing is inherited from it.
    const keys = Object.keys(properties);
    const required = new Set(requiredList as string[]);

    if (
        keys.length === 0 ||
        keys.length > MAX_PROPERTIES ||
        [...required].some((name) => !keys.includes(name)) ||
        keys.some((name) => !isRecord(properties[name]))
    ) {
        return unsupported;
    }

    // Every member that is `null` is absent, in each property.
    const posable: Record<string, Record<string, unknown>> = Object.fromEntries(keys.map((key) => [key, withoutNulls(properties[key] as Record<string, unknown>)]));

    // A form that asks for a secret is declined as a whole, whatever else is wrong with it.
    const labels = secretLabels(message, schema, posable, scrub);

    if (labels.length > 0) {
        return { kind: "refused", labels, message, reason: "secret" };
    }

    const poses = poseAll(posable, required, scrub);

    if (poses === undefined || poses.length === 0 || poses.length > QUESTION_LIMITS.fields) {
        return unsupported;
    }

    return { fields: poses.map((posed) => posed.field), kind: "ready", message, toContent: (answers) => contentOf(poses, answers) };
};

// ─── The core's gate ───────────────────────────────────────────────────────

export type QuestionOutcome = { answers: HostAnswer[]; outcome: "answered" } | { outcome: "cancelled" | "declined" | "expired" };

/** What the core is handed (`acp_question.rs#QuestionRequest`). */
export interface QuestionAsk {
    agentLabel: string;
    fields: HostQuestionField[];
    message: string;
    /** The id the backend and the phone know the question by (`question_request` in the turn post); a remote answer names it. */
    requestId: string;
    /** Our session id, not the agent's. */
    sessionId: string;
}

export interface QuestionGate {
    ask: (request: QuestionAsk) => Promise<QuestionOutcome>;
    /** The agent withdrew one question: it is answered cancelled. `false` when the core does not hold it (yet). */
    cancel: (sessionId: string, requestId: string) => boolean;
    /** Answers every question still waiting for this session as cancelled. */
    cancelSession: (sessionId: string) => void;
}

/** The core, as far as the gate needs it. */
interface QuestionCore {
    acpQuestionAsk: (request: string) => Promise<string>;
    acpQuestionCancel: (sessionId: string, requestId: string) => boolean;
    acpQuestionCancelSession: (sessionId: string) => void;
}

const ENDS = new Set<unknown>(["cancelled", "declined", "expired"]);

const isAnswerValue = (value: unknown): value is AnswerValue =>
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && (value as unknown[]).every((pick) => Number.isSafeInteger(pick)));

/** Asks the person through the core, which decides what an answer may be. Anything unexpected is a cancel: an agent is never left waiting. */
export const coreQuestionGate = (core: QuestionCore): QuestionGate => {
    return {
        ask: async (request) => {
            try {
                const outcome: unknown = JSON.parse(await core.acpQuestionAsk(JSON.stringify(request)));

                if (isRecord(outcome)) {
                    if (ENDS.has(outcome.outcome)) {
                        return { outcome: outcome.outcome as "cancelled" | "declined" | "expired" };
                    }

                    if (
                        outcome.outcome === "answered" &&
                        Array.isArray(outcome.answers) &&
                        (outcome.answers as unknown[]).every((answer) => isRecord(answer) && typeof answer.id === "string" && isAnswerValue(answer.value))
                    ) {
                        return { answers: outcome.answers as HostAnswer[], outcome: "answered" };
                    }
                }
            } catch {
                // Falls through.
            }

            return { outcome: "cancelled" };
        },
        cancel: (sessionId, requestId) => core.acpQuestionCancel(sessionId, requestId),
        cancelSession: (sessionId) => core.acpQuestionCancelSession(sessionId),
    };
};
