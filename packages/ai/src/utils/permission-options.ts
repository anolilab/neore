/**
 * Which of a coding agent's options may answer "allow once". The kind does not say how far an option reaches: a request to leave plan mode
 * can offer "approve edits by hand", "accept edits" and "bypass permissions" as the same kind, in any order. The computer's core holds
 * every answer to the same rule (`packages/device-core/src/acp_options.rs`; `tests/common/permission_options.json` pins the two together);
 * this copy decides what is offered. It reads what the agent calls its option: one that hides what it does cannot be told by this.
 */
export interface PermissionOptionLike {
    kind: string;
    name: string;
    optionId: string;
}

/** What a request says of itself, as far as its options are read by it. */
export interface RequestLike {
    command?: unknown;
    kind?: unknown;
    plan?: unknown;
}

/** Ends the checks by itself, on a plan. Looked for with nothing but letters left, so a break inside the word hides nothing. */
const BYPASS = ["autopilot", "bypass", "dangerously", "fullaccess", "unrestricted", "yolo"];
/** The same for any other request, whose option can be named after the command it asks for: few, and in the name only whole phrases. */
const BYPASS_ID_ANYWHERE = ["bypass", "fullaccess", "yolo"];
const BYPASS_ANYWHERE = ["bypassallapproval", "bypassallpermission", "bypassapproval", "bypasspermission"];
/** "without asking", "skip all the checks", "never prompt": one of the first, and soon after it a word that begins with one of the second. */
const ENDS = new Set([
    "disable",
    "disabled",
    "dont",
    "ignore",
    "never",
    "no",
    "not",
    "off",
    "omit",
    "remove",
    "skip",
    "skipping",
    "stop",
    "suppress",
    "without",
]);
const CHECKS = ["approv", "ask", "check", "confirm", "permission", "prompt", "question"];
/** "allow all", "trust everything", "run any command": unless it is edits that are meant. */
const GRANTS = new Set(["accept", "allow", "approve", "execute", "grant", "run", "trust"]);
const EVERYTHING = new Set(["all", "any", "anything", "every", "everything"]);
const EDITS = ["change", "edit", "file"];
const WIDE = new Set(["always", "anything", "everything", "rest", "session"]);
/** Kinds of call whose options can be named after the command, the file or the search they ask for. */
const NAMED_AFTER_THE_CALL = new Set(["delete", "edit", "execute", "fetch", "move", "read", "search"]);

const WITHIN = 3;
const APOSTROPHES = /['\u{2019}]/gu;
const CAMEL_CASE = /([a-z])([A-Z])/gu;
const BETWEEN_WORDS = /[^\dA-Za-z]+/u;

/** The words of an id or a name, `camelCase` taken apart, in lower case. */
const wordsOf = (text: string): string[] =>
    text
        .replaceAll(APOSTROPHES, "")
        .replaceAll(CAMEL_CASE, "$1 $2")
        .split(BETWEEN_WORDS)
        .filter((word) => word !== "")
        .map((word) => word.toLowerCase());

const beginsWithOne = (word: string, starts: ReadonlyArray<string>): boolean => starts.some((start) => word.startsWith(start));

const endsChecks = (words: ReadonlyArray<string>): boolean =>
    words.some((word, at) => ENDS.has(word) && words.slice(at + 1, at + 1 + WITHIN).some((later) => beginsWithOne(later, CHECKS)));

const grantsEverything = (words: ReadonlyArray<string>): boolean =>
    words.some((word, at) => {
        if (!EVERYTHING.has(word) || words.slice(Math.max(0, at - WITHIN), at).every((before) => !GRANTS.has(before))) {
            return false;
        }

        // "all edits" is about edits; "all edits and commands" is not.
        return !beginsWithOne(words[at + 1] ?? "", EDITS) || words[at + 2] === "and";
    });

const grantsEdits = (words: ReadonlyArray<string>): boolean =>
    words.some(
        (word, at) =>
            (word.startsWith("auto") || GRANTS.has(word) || EVERYTHING.has(word)) &&
            words.slice(at + 1, at + 1 + WITHIN).some((later) => beginsWithOne(later, EDITS)),
    );

const isBypass = (letters: string, words: ReadonlyArray<string>): boolean =>
    BYPASS.some((word) => letters.includes(word)) || endsChecks(words) || grantsEverything(words);

/** Whether an option is read as one that accepts a plan: also for any request whose option names hold nothing of the call. Not every agent says `switch_mode`. */
export const isPlanLike = ({ command, kind, plan }: RequestLike): boolean =>
    kind === "switch_mode" || plan !== undefined || (command === undefined && !(typeof kind === "string" && NAMED_AFTER_THE_CALL.has(kind)));

/**
 * How much of the agent's later work the option also allows: `0` none that it says, `1` its edits, `2` what it decides itself, and `undefined`
 * for one that ends its permission checks, which is never an answer.
 */
export const reachOf = ({ name, optionId }: Pick<PermissionOptionLike, "name" | "optionId">, isPlan: boolean): 0 | 1 | 2 | undefined => {
    const id = wordsOf(optionId);
    const words = wordsOf(name);

    if (!isPlan) {
        const isBypassHere = BYPASS_ID_ANYWHERE.some((word) => id.join("").includes(word)) || BYPASS_ANYWHERE.some((phrase) => words.join("").includes(phrase));

        return isBypassHere ? undefined : 0;
    }

    if (isBypass(id.join(""), id) || isBypass(words.join(""), words)) {
        return undefined;
    }

    const both = [...id, ...words];

    if (both.some((word) => word.startsWith("manual"))) {
        return 0;
    }

    if (grantsEdits(id) || grantsEdits(words)) {
        return 1;
    }

    return both.some((word) => word.startsWith("auto") || WIDE.has(word)) ? 2 : 0;
};

/**
 * The options without an allow that ends the agent's permission checks, the one that allows least first: a client answers with the first of its
 * kind. None at all when two share an id: the agent is told only the id, so it could read another option than the one that was meant.
 */
export const answerableOptions = <OPTION extends PermissionOptionLike>(options: ReadonlyArray<OPTION>, isPlan: boolean): OPTION[] => {
    if (new Set(options.map((option) => option.optionId)).size < options.length) {
        return [];
    }

    return options
        .flatMap((option) => {
            const reach = option.kind.startsWith("allow") ? reachOf(option, isPlan) : 0;

            return reach === undefined ? [] : [{ option, reach }];
        })
        .toSorted((a, b) => a.reach - b.reach)
        .map(({ option }) => option);
};

/** What the agent calls its allow, when a plain "Allow once" would not say all of it: it accepts a plan, or lets later steps through as well. */
export const allowSays = (options: ReadonlyArray<PermissionOptionLike>, request: RequestLike): string | undefined => {
    const allow = options.find((option) => option.kind === "allow_once");

    if (allow === undefined) {
        return undefined;
    }

    return request.plan !== undefined || request.kind === "switch_mode" || reachOf(allow, isPlanLike(request)) !== 0 ? allow.name : undefined;
};
