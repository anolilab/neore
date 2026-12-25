/**
 * What `neore code` must not write to a file or show: the values of the keys it holds, and text that looks like one. The
 * second is a guess by shape, for the history and the session list, and errs on the side of not saving.
 */
import { isSecretName } from "./process";

/** Below this a value is an ordinary word (`PIN_TOKEN=test`), and refusing to save every message with it would be no help. */
const MIN_VALUE_CHARS = 6;

const SHAPES: ReadonlyArray<RegExp> = [
    // Keys that say what they are: `sk-...`, `nk_...`, `ghp_...`, `xoxb-...`, `AKIA...`, `AIza...`, `AQ....`, `glpat-...`.
    /\b(?:sk|pk|rk|nk|gk|gh[oprsu]|github_pat|glpat|npm|xox[abeoprs]|hf|whsec)[-_][\w-]{8,}/iu,
    /\b(?:AKIA|ASIA)[0-9A-Z]{12,}|\bAIza[\w-]{20,}|(?<![\w.])AQ\.[\w-]{30,}/u,
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY/u,
    /\beyJ[\w-]{8,}\.[\w-]{8,}/u,
    // `password = ...`, `api_key: ...`, `Authorization: Bearer ...`.
    /(?:api[-_ ]?key|passw(?:or)?d|passphrase|secret|token)["']?\s{0,4}(?:[:=]|is\s)\s{0,4}\S{4,}/iu,
    /\bbearer\s{1,4}\S{8,}/iu,
    // A login in an address.
    /:\/\/[^\s/:@]{1,100}:[^\s/@]{1,200}@/u,
];

/** A long run of letters and digits mixed, with no reason to be a word: a random key of no known kind (or a commit id, which is no loss). */
const RUN = /[\w+/=-]{32,}/gu;
const DIGIT = /\d/u;
const LETTER = /[a-z]/iu;
const isRandom = (run: string): boolean => !run.includes("/") && DIGIT.test(run) && LETTER.test(run);

/** The values of every variable of `env` that is named like a key. */
export const secretValues = (env: NodeJS.ProcessEnv): string[] =>
    Object.entries(env).flatMap(([name, value]) => (value !== undefined && value.trim().length >= MIN_VALUE_CHARS && isSecretName(name) ? [value] : []));

/** Whether `text` holds one of `values`, or something with the shape of a secret. */
export const hasSecret = (text: string, values: ReadonlyArray<string>): boolean =>
    values.some((value) => text.includes(value)) || SHAPES.some((shape) => shape.test(text)) || (text.match(RUN) ?? []).some((run) => isRandom(run));

/** `text` without its end when that is the beginning of a secret still arriving: a value split between two pieces never flashes by. */
export const withoutPartialSecret = (text: string, secrets: ReadonlyArray<string>): string => {
    let cut = text.length;

    for (const secret of secrets) {
        for (let length = Math.min(secret.length - 1, text.length); length >= 4; length -= 1) {
            if (text.endsWith(secret.slice(0, length))) {
                cut = Math.min(cut, text.length - length);
                break;
            }
        }
    }

    return text.slice(0, cut);
};
