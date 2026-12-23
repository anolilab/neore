/**
 * Secrets `redactSecrets` leaves in a command or a task title: a value after a password flag, credentials in an address,
 * a `KEY=value` prefix, a short random token. It needs a name or 32 random characters; what a coding agent ran often has
 * neither. A match withholds the whole line (`work-checkpoint.ts`), so these lean towards withholding.
 */
import { looksLikeRandomSecret } from "../../lib/secret-redaction";

/** A long flag that is given a value: `--password x`, `--api-key=x`. */
const FLAG_WITH_VALUE = /(?<![\w-])--([a-z\d-]+)(?:=|\s+)(?!-)\S/gi;
/** A flag whose name ends in a secret's word (`--client-secret`). `--no-…` takes no value. */
const SECRET_FLAG_NAME = /(?:^|-)(?:pass|passwd|password|passphrase|pwd|secret|token|auth|credentials?|(?:api|access|secret|private)-?key)$/i;
const NEGATED_FLAG = /^no-/i;

/** Programs whose `-p` is a password, attached (`mysql -phunter2`) or not. */
const PASSWORD_DASH_P = /\b(?:sshpass|mysql|mariadb|mongo|mongosh|docker\s+login)\b[^\n]*?\s-p\s*(?!-)\S/i;

/** Any other `-p value`: a port, a path or a package name, unless the value reads as a password. */
const DASH_P_VALUE = /(?<!\S)-p\s+(\S+)/g;

/** `curl -u name:password`; `docker run -u 1000:1000` names a user and a group. */
const USER_PAIR = /(?<!\S)(?:-u|--user)(?:=|\s+)["']?[^\s"':]+:(?!\d+(?![^\s"']))[^\s"']/;

/** `scheme://name:password@host`, the name possibly empty. */
const ADDRESS_CREDENTIALS = /\b[a-z][\w+.-]*:\/\/[^\s"'/@:]*:[^\s"'/@]+@/i;

/** `name:password@host` with no scheme, as one word: matched per word, so a long title is read once. */
const BARE_CREDENTIALS = /^[^/:=@]+:[^/@]+@([\w.-]+)/;
const BETWEEN_WORDS = /[\s"']+/;
/** What makes the part after the `@` a machine: `localhost`, an IP address or a top-level name (`react@18.3.1` has none). */
const HOST_NAME = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3})$|\.[a-z]{2,}/i;

const ASSIGNMENT = /(?<![\w-])([a-z_]\w*)=("[^"]*"|'[^']*'|[^\s"']+)/gi;
const SECRET_NAME = /(?:pass|passwd|password|passphrase|pwd|secret|token|key|auth|credentials?)$/i;
/** A variable's name as a shell spells it: only such an assignment is judged by its value alone. */
const ENVIRONMENT_NAME = /^[A-Z_][A-Z\d_]*$/;
/** A switch or a reference to another variable, not a secret written out. */
const NOT_A_LITERAL = /^(?:\$.*|0|1|true|false|yes|no|on|off)$/i;
const WRAPPING_QUOTES = /^["']|["']$/g;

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

/** A short random token: below the 32 characters from which `redactSecrets` judges a string on its own. */
const TOKEN_RUN = /[a-z\d]{20,}/gi;
const CHARACTER_RUNS = /[a-z]+|[A-Z]+|\d+/g;
/** Characters per run of one case or of digits: a random string switches about every character or two, a name seldom. */
const MAX_RANDOM_CLASS_RUN = 2;
/** A hex key is this long or longer; 40 is a commit's hash, and from 48 `redactSecrets` takes it. */
const MIN_HEX_KEY = 32;
const COMMIT_HASH = 40;
const HEX = /^[\da-f]+$/i;

const isRandomToken = (run: string): boolean => {
    if (HEX.test(run)) {
        return run.length >= MIN_HEX_KEY && run.length !== COMMIT_HASH && DIGIT.test(run) && LETTER.test(run);
    }

    return looksLikeRandomSecret(run) && run.length / (run.match(CHARACTER_RUNS)?.length ?? 1) <= MAX_RANDOM_CLASS_RUN;
};

const isSecretAssignment = ([, name = "", quoted = ""]: RegExpMatchArray): boolean => {
    const value = quoted.replaceAll(WRAPPING_QUOTES, "");

    if (value === "" || NOT_A_LITERAL.test(value)) {
        return false;
    }

    return SECRET_NAME.test(name) || (ENVIRONMENT_NAME.test(name) && looksLikePassword(value));
};

const anyMatch = (text: string, pattern: RegExp, judge: (match: RegExpExecArray) => boolean): boolean => {
    for (const match of text.matchAll(pattern)) {
        if (judge(match)) {
            return true;
        }
    }

    return false;
};

export const holdsBareSecret = (text: string): boolean =>
    [PASSWORD_DASH_P, USER_PAIR, ADDRESS_CREDENTIALS].some((pattern) => pattern.test(text)) ||
    anyMatch(text, FLAG_WITH_VALUE, ([, name = ""]) => !NEGATED_FLAG.test(name) && SECRET_FLAG_NAME.test(name)) ||
    text.split(BETWEEN_WORDS).some((word) => HOST_NAME.test(BARE_CREDENTIALS.exec(word)?.[1] ?? "")) ||
    anyMatch(text, DASH_P_VALUE, ([, value = ""]) => looksLikePassword(value, 4)) ||
    anyMatch(text, ASSIGNMENT, isSecretAssignment) ||
    (text.match(TOKEN_RUN) ?? []).some((run) => isRandomToken(run));
