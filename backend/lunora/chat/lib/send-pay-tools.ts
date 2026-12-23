/**
 * Which MCP and connector tools send something out or pay. Such a tool is never allowed for good: see
 * `isAlwaysAllowRefused` (`tool-permissions.ts`). Judged by the tool's name alone, never by what its server says
 * about it, and not by whether it writes: most write tools stay allowable.
 *
 * No imports: the web app reads it too.
 */

/** Name words that send something out or pay. Compared whole: `payments` and `sent` are not on the list. */
const SEND_PAY_WORDS: ReadonlySet<string> = new Set([
    "broadcast",
    "buy",
    "charge",
    "checkout",
    "comment",
    "donate",
    "forward",
    "invite",
    "notify",
    "pay",
    "payout",
    "post",
    "postmessage",
    "publish",
    "purchase",
    "refund",
    "reply",
    "respond",
    "send",
    "sendemail",
    "sendinvoice",
    "sendmail",
    "sendmessage",
    "sendsms",
    "share",
    "submit",
    "subscribe",
    "transfer",
    "tweet",
    "withdraw",
]);

/** Words that are verbs only at the start of a name (`email_report`), and nouns anywhere else (`create_email_filter`). */
const LEADING_SEND_WORDS: ReadonlySet<string> = new Set(["dm", "email", "message", "order", "sms"]);

/** Words that send after `and` or `then`, beside {@link SEND_PAY_WORDS}: `find_and_message_user`. */
const CHAINED_SEND_WORDS: ReadonlySet<string> = new Set(["message", "order"]);

/** A name that reaches one of these before any word above reads, drafts or removes: `get_post`, `create_draft_reply`. */
const HARMLESS_VERBS: ReadonlySet<string> = new Set([
    "check",
    "count",
    "delete",
    "describe",
    "draft",
    "fetch",
    "find",
    "get",
    "list",
    "lookup",
    "query",
    "read",
    "remove",
    "retrieve",
    "search",
    "show",
    "view",
]);

/** A verb and a noun that send or commit money only together: `create_message`, `payments_create`, `finalize_invoice`. */
const SEND_PAY_PAIRS: ReadonlyArray<{ nouns: ReadonlyArray<string>; verbs: ReadonlyArray<string> }> = [
    { nouns: ["invoice", "invoices"], verbs: ["finalise", "finalize"] },
    { nouns: ["message", "messages"], verbs: ["add", "create", "insert", "new", "post", "submit", "write"] },
    { nouns: ["order", "orders"], verbs: ["add", "authorise", "authorize", "capture", "complete", "confirm", "create", "make", "new", "place", "submit"] },
    {
        nouns: ["payment", "payments"],
        verbs: [
            "approve",
            "authorise",
            "authorize",
            "capture",
            "complete",
            "confirm",
            "create",
            "execute",
            "initiate",
            "make",
            "process",
            "release",
            "schedule",
            "submit",
        ],
    },
    { nouns: ["subscription", "subscriptions"], verbs: ["add", "create", "start"] },
];

/** Nouns that {@link INERT_NOUNS} right after them turn into a description: `create_message_template`, `create_payment_method`. */
const DESCRIBED_NOUNS: ReadonlySet<string> = new Set(["message", "messages", "order", "orders", "payment", "payments"]);

/** What the noun before it only describes. Anywhere else it changes nothing: `create_message_from_template` sends. */
const INERT_NOUNS: ReadonlySet<string> = new Set(["method", "methods", "template", "templates"]);

/** After a leading `message` or `order`, what reads about it beside the harmless verbs: `order_status`, `message_history`. */
const ABOUT_WORDS: ReadonlySet<string> = new Set(["history", "status"]);

/** Tools of our catalogued connectors (`connectors/seed.ts`) that send, listed whole because their names do not plainly say so. */
const CATALOGUE_SEND_TOOLS: ReadonlySet<string> = new Set([
    // GitHub: each submits a review on a pull request.
    "create_and_submit_pull_request_review",
    "create_pull_request_review",
    "pull_request_review_write",
    // Slack: sends the message later.
    "slack_schedule_message",
    "submit_pending_pull_request_review",
]);

const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g;
const NON_LETTER_RE = /[^a-z]+/i;
const CHECK_OUT_RE = /\bcheck out\b/;

/** `getPost`, `get-post` and `get.post` alike give `["get", "post"]`; `check_out` is one word, `checkout`. */
const wordsOf = (name: string): string[] =>
    name
        .replaceAll(CAMEL_BOUNDARY_RE, " ")
        .split(NON_LETTER_RE)
        .filter(Boolean)
        .map((word) => word.toLowerCase())
        .join(" ")
        .replace(CHECK_OUT_RE, "checkout")
        .split(" ");

export const isSendOrPayTool = (toolName: string): boolean => {
    if (CATALOGUE_SEND_TOOLS.has(toolName)) {
        return true;
    }

    const words = wordsOf(toolName);

    // `message_count`, `order_status` and `message_templates_list` are about a thing; `message_user` sends one.
    const readsAbout =
        DESCRIBED_NOUNS.has(words[0] as string) && (INERT_NOUNS.has(words[1] ?? "") || words.some((word) => HARMLESS_VERBS.has(word) || ABOUT_WORDS.has(word)));

    if (LEADING_SEND_WORDS.has(words[0] as string) && !readsAbout) {
        return true;
    }

    // `get_and_send_report` still sends.
    const sendsAfter = (word: string): boolean => SEND_PAY_WORDS.has(word) || CHAINED_SEND_WORDS.has(word);

    if (words.some((word, index) => (word === "and" || word === "then") && sendsAfter(words[index + 1] ?? ""))) {
        return true;
    }

    const first = words.find((word) => SEND_PAY_WORDS.has(word) || HARMLESS_VERBS.has(word));

    if (first !== undefined) {
        return SEND_PAY_WORDS.has(first);
    }

    const things = words.filter((word, index) => !(DESCRIBED_NOUNS.has(word) && INERT_NOUNS.has(words[index + 1] ?? "")));

    return SEND_PAY_PAIRS.some(({ nouns, verbs }) => words.some((word) => verbs.includes(word)) && things.some((word) => nouns.includes(word)));
};

/**
 * Whether a stored permission key, `mcp:<server>:<tool>` or `connector:<slug>:<tool>`, names a tool that sends or pays.
 * A server name may hold a colon, so both readings of where the tool name starts are tried. Any other key is `false`.
 */
export const isSendOrPayKey = (key: string): boolean => {
    const [source, , ...rest] = key.split(":");

    if ((source !== "mcp" && source !== "connector") || rest.length === 0) {
        return false;
    }

    return isSendOrPayTool(rest.join(":")) || isSendOrPayTool(rest.at(-1) as string);
};
