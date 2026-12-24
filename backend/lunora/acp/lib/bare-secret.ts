/**
 * Secrets `redactSecrets` leaves in a command or a task title: a value after a password flag, credentials in an address,
 * a `KEY=value` prefix, a short random token. It needs a name it knows or 32 random characters; what a coding agent ran
 * often has neither. A match withholds the whole line (`work-checkpoint.ts`), so these lean towards withholding, short of
 * what coding work says all day: flags named in prose, commit hashes, package names.
 */
import { looksLikeRandomSecret } from "../../lib/secret-redaction";

/** A long flag and the word given to it. */
const FLAG_WITH_VALUE = /(?<![\w-])--([\w-]+)(?:=|\s+)(?!--)["']?([^\s"']+)/g;
/** `--db-password-prod` names a password as `--db-password` does. */
const STAGE_SUFFIX = /[-_](?:prod|dev|staging|test|old|new|\d+)$/i;
const SECRET_FLAG_END = /(?:passw(?:or)?d|passphrase|passcode|pwd|pw|secret|token|credentials?|apikey)$/i;
const SECRET_KEY_FLAG_END = /(?:api|access|secret|private)[-_]?key$/i;
/** `pass` and `auth` only as a word of their own: `--bypass` and `--oauth` take no secret. */
const SHORT_SECRET_FLAG = /(?:^|[-_])(?:pass|auth)$/i;
const NEGATED_FLAG = /^no-/i;
/** What follows a flag in a sentence about it (`Add the --token flag`). */
const PROSE_AFTER_FLAG = new Set(
    "a an and argument arguments as bug correctly flag flags for from handling in is must of on option optional options or parameter parsing required should support the to value values when with".split(
        " ",
    ),
);
const AFTER_A_WORD = /[^a-z]$/i;
const isProse = (word: string): boolean => PROSE_AFTER_FLAG.has(word.toLowerCase().replace(AFTER_A_WORD, ""));

/** Signing in, `sshpass` and the MongoDB tools: their `-p` is the password, whatever it reads like. */
const LOGIN_DASH_P = /\b(?:login|sshpass|mongo\w*)\b[^\n;&|]*?\s-p(?:=|\s*)(?!-)([^\s;&|]+)/i;
/** MySQL takes it attached; apart, `-p` asks for it and the next word is the database. */
const ATTACHED_DASH_P = /\b(?:mysql\w*|mariadb[\w-]*)\b[^\n;&|]*?\s-p[^\s-]/i;
/** Programs whose `-p` is a package, a project or a path. */
const OTHER_DASH_P = /\b(?:cargo|cp|mkdir|patch|pytest|tar|tsc)\b/;
/** Any other `-p value`: a port, a path or a name, unless the value reads as a password. */
const DASH_P_VALUE = /(?<![\w-])-p(?:=|\s+)(\S+)/g;

/** A name and a password joined by a colon after `-u`, `-su`, `--user` or `--proxy-user`. */
const USER_PAIR = /(?<![\w-])(?:-[a-tv-z]*u|--(?:proxy-)?user)(?:=|\s*)["']?([^\s"':=]+):([^\s"']+)/gi;
const DIGITS = /^\d+$/;

/** `scheme://name:password@host`, the name possibly empty; a port and a path are not a password. */
const ADDRESS_CREDENTIALS = /\b[a-z][\w+.-]*:\/\/[^\s"'/@:]*:(?!\d{1,5}\/)[^\s"']+@/i;
/** `scheme://token@host`. */
const ADDRESS_USER = /:\/\/([^\s"'/@:]+)@/;
const LONG_USER_NAME = 20;
/** `name:password@host` with no scheme, as one word: matched per word, so a long title is read once. */
const BARE_CREDENTIALS = /^(?!(?:npm|jsr|workspace|mailto|file):)[^/:=@]+:[^/@]+@([\w.-]+)/i;
const BETWEEN_WORDS = /[\s"']+/;
const FINAL_DOT = /\.$/;
/** What makes the part after the `@` a machine: a name or an IP address, not a version or a digest. */
const HOST_NAME = /^(?!sha\d)(?:[a-z][\w-]*(?:\.[\w-]+)*|(?:\d{1,3}\.){3}\d{1,3})$/i;

const ASSIGNMENT = /(?<![\w-])([a-z_]\w*)=("[^"]*"|'[^']*'|[^\s"']+)/gi;
/** A variable's name as a shell spells it. */
const ENVIRONMENT_NAME = /^[A-Z_][A-Z\d_]*$/;
/** One `_` part of such a name that says it holds a secret: `SECRET_KEY_BASE`, `TOKEN2`. */
const SECRET_PART = /(?:PASS|PASSWORD|PASSWD|PASSPHRASE|PASSCODE|PWD|PW|PIN|SECRET|TOKEN|KEY|AUTH|CREDENTIALS?|CREDS)\d*$/;
/** Names that say so in any spelling; a lower-case `key=` or `sortKey=` is code. */
const SPELLED_SECRET = /(?:passw(?:or)?d|passphrase|pwd|secret|token|api_?key)$/i;
/** `AUTH_URL`, `TOKEN_LIMIT`: about a secret, not one. Credentials inside an address are found on their own. */
const ABOUT_A_SECRET = /_(?:ENABLED|LIMIT|MODE|URL)$/;
const SWITCH_VALUE = /^(?:0|1|true|false|yes|no|on|off)$/i;
const REFERENCE = /^\$\{?[a-z_]\w*\}?$/i;
const A_PATH = /^\.{0,2}\//;
const WRAPPING_QUOTES = /^["']|["']$/g;
/** Below this a value is a version or a short code (`CACHE_KEY=v2`). */
const MIN_NAMED_VALUE = 4;
/** A value judged alone has to be longer than `node22` or `es2022`. */
const MIN_UNNAMED_VALUE = 7;

const LETTER = /[a-z]/i;
const DIGIT = /\d/;
const SYMBOL = /[!#%^&*]/;
/** What names, paths, versions and packages are written with. */
const SEPARATOR = /[./:_-]/;

/**
 * A word that reads as a password rather than a name: letters mixed with digits or symbols, and none of the marks a path,
 * a version or a script name has.
 */
export const looksLikePassword = (word: string, minimum = 6): boolean =>
    word.length >= minimum && !SEPARATOR.test(word) && LETTER.test(word) && (DIGIT.test(word) || SYMBOL.test(word));

/** A short random token, below the 32 characters from which `redactSecrets` judges a string on its own. */
const TOKEN_RUN = /[\w-]{16,}/g;
const TOKEN_PARTS = /[_-]/;
const MIN_MIXED_PART = 5;
const CHARACTER_RUNS = /[a-z]+|[A-Z]+|\d+/g;
/** Characters per run of one case or of digits: a random string switches about every character or two, a name seldom. */
const MAX_RANDOM_CLASS_RUN = 2;
/** A hex key is this long or longer; 40 is a commit's hash, and from 48 `redactSecrets` takes it. */
const MIN_HEX_KEY = 32;
const COMMIT_HASH = 40;
const HEX = /^[\da-f]+$/i;
/** A long word of lower-case letters and digits switches less often; this many groups of digits in it is no name. */
const LONG_PART = 20;
const DIGIT_GROUPS = /\d+/g;
const MANY_DIGIT_GROUPS = 4;

const isRandomToken = (run: string): boolean => {
    if (HEX.test(run)) {
        return run.length >= MIN_HEX_KEY && run.length !== COMMIT_HASH && DIGIT.test(run) && LETTER.test(run);
    }

    const parts = run.split(TOKEN_PARTS);

    if (parts.some((part) => part.length >= LONG_PART && LETTER.test(part) && (part.match(DIGIT_GROUPS)?.length ?? 0) >= MANY_DIGIT_GROUPS)) {
        return true;
    }

    const joined = parts.join("");

    // `us-east-1a-x86-v2` switches often too, but in parts too short to be a token's.
    return (
        parts.some((part) => part.length >= MIN_MIXED_PART && LETTER.test(part) && DIGIT.test(part)) &&
        looksLikeRandomSecret(run) &&
        joined.length / (joined.match(CHARACTER_RUNS)?.length ?? 1) <= MAX_RANDOM_CLASS_RUN
    );
};

const isSecretFlag = ([, name = "", value = ""]: RegExpMatchArray): boolean => {
    const bare = name.replace(STAGE_SUFFIX, "");

    return !NEGATED_FLAG.test(bare) && !isProse(value) && [SECRET_FLAG_END, SECRET_KEY_FLAG_END, SHORT_SECRET_FLAG].some((pattern) => pattern.test(bare));
};

/** `-u 1000:1000`, `-u node:node` and `-u $(id -u):$(id -g)` name a user and a group. */
const isUserPair = ([, name = "", secret = ""]: RegExpMatchArray): boolean =>
    name !== secret && !secret.startsWith("$") && !(DIGITS.test(name) && DIGITS.test(secret));

const isSecretAssignment = ([, name = "", quoted = ""]: RegExpMatchArray): boolean => {
    const value = quoted.replaceAll(WRAPPING_QUOTES, "");

    // Single quotes make a `$…` the value itself, not a variable.
    if (value === "" || SWITCH_VALUE.test(value) || A_PATH.test(value) || (!quoted.startsWith("'") && REFERENCE.test(value))) {
        return false;
    }

    if (SPELLED_SECRET.test(name)) {
        return true;
    }

    if (!ENVIRONMENT_NAME.test(name)) {
        return false;
    }

    const named = !ABOUT_A_SECRET.test(name) && name.split("_").some((part) => SECRET_PART.test(part));

    return (named && value.length >= MIN_NAMED_VALUE) || looksLikePassword(value, MIN_UNNAMED_VALUE);
};

const anyMatch = (text: string, pattern: RegExp, judge: (match: RegExpExecArray) => boolean): boolean => {
    for (const match of text.matchAll(pattern)) {
        if (judge(match)) {
            return true;
        }
    }

    return false;
};

const hasPasswordDashP = (text: string): boolean => {
    const login = LOGIN_DASH_P.exec(text)?.[1];

    return (
        (login !== undefined && !isProse(login)) ||
        ATTACHED_DASH_P.test(text) ||
        (!OTHER_DASH_P.test(text) && anyMatch(text, DASH_P_VALUE, ([, value = ""]) => looksLikePassword(value, 4)))
    );
};

const hasAddressCredentials = (text: string): boolean => {
    const user = ADDRESS_USER.exec(text)?.[1] ?? "";

    return (
        ADDRESS_CREDENTIALS.test(text) ||
        looksLikePassword(user) ||
        user.length >= LONG_USER_NAME ||
        // The dot that ends a sentence is not part of the host's name.
        text.split(BETWEEN_WORDS).some((word) => HOST_NAME.test((BARE_CREDENTIALS.exec(word)?.[1] ?? "").replace(FINAL_DOT, "")))
    );
};

export const holdsBareSecret = (text: string): boolean =>
    anyMatch(text, FLAG_WITH_VALUE, isSecretFlag) ||
    hasPasswordDashP(text) ||
    anyMatch(text, USER_PAIR, isUserPair) ||
    hasAddressCredentials(text) ||
    anyMatch(text, ASSIGNMENT, isSecretAssignment) ||
    (text.match(TOKEN_RUN) ?? []).some((run) => isRandomToken(run));
