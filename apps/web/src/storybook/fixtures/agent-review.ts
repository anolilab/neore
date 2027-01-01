import type { DiffComment } from "@neore/client-runtime";
import { composeDiffComments, parsePatchFiles, rangeOf } from "@neore/client-runtime";
import type { ChatMessage } from "./chat";
import { assistantMessage, userMessage } from "./chat";

/** One hunk: its lines as a patch has them (`+`, `-` or a space first), under a header that counts them. */
const hunk = (start: number, lines: ReadonlyArray<string>): string => {
    const count = (mark: string) => lines.filter((line) => !line.startsWith(mark)).length;

    return [`@@ -${String(start)},${String(count("+"))} +${String(start)},${String(count("-"))} @@`, ...lines].join("\n");
};

/** A file's part of a patch, as the desktop app writes it: no `diff --git` line, `/dev/null` for a side that is not there. */
const filePatch = (path: string, hunks: ReadonlyArray<string>, side: "created" | "deleted" | "edited" = "edited"): string =>
    `${[`--- ${side === "created" ? "/dev/null" : `a/${path}`}`, `+++ ${side === "deleted" ? "/dev/null" : `b/${path}`}`, ...hunks].join("\n")}\n`;

/** A coding agent's reply with the files it wrote, counted from its patch. */
export const agentReply = (text: string, order: number, patch: string): ChatMessage =>
    assistantMessage(text, order, {
        hostChanges: {
            files: parsePatchFiles(patch).map(({ lines, path }) => {
                return {
                    added: lines.filter((line) => line.kind === "add").length,
                    path,
                    removed: lines.filter((line) => line.kind === "remove").length,
                };
            }),
            patch,
        },
    });

/** The message "Send to agent" makes of comments drafted on a diff. */
export const reviewMessage = (comments: ReadonlyArray<Omit<DiffComment, "id" | "messageId">>, order: number): ChatMessage => {
    const composed = composeDiffComments(
        comments.map((comment, index) => {
            return { ...comment, id: String(index), messageId: "reviewed" };
        }),
    );

    if (!composed.ok) {
        throw new Error(`These comments make no message: ${composed.reason}`);
    }

    return userMessage(composed.text, order);
};

const INVOICE = "src/billing/invoice.ts";
const LEGACY = "src/billing/legacy-rounding.ts";
const DOCS = "docs/billing.md";

const FIRST_PATCH =
    filePatch(INVOICE, [
        hunk(38, [
            " export const invoiceTotal = (lines: InvoiceLine[]): number => {",
            "-    return lines.reduce((sum, line) => sum + line.amount, 0);",
            "+    const rounded = lines.map((line) => roundToCents(line.amount));",
            "+",
            "+    return roundToCents(rounded.reduce((sum, amount) => sum + amount, 0));",
            " };",
        ]),
    ]) +
    filePatch(LEGACY, [
        hunk(1, ["-export const round = (value: number) => Math.round(value);", "+export const round = (value: number): number => Math.round(value);"]),
    ]) +
    filePatch(DOCS, [hunk(12, [" ## Totals", " ", "+Totals are rounded to cents.", " "])]);

const [INVOICE_FILE] = parsePatchFiles(FIRST_PATCH);

/** The added lines the first comment is on. */
const ROUNDING_LINES = rangeOf((INVOICE_FILE?.lines ?? []).filter((line) => line.selectable).slice(2, 5));

/** The work the review is about: the prompt and the reply whose diff was commented on. */
export const REVIEWED_WORK: ChatMessage[] = [
    userMessage("Round invoice totals to cents and note it in the docs.", 0),
    agentReply("Invoice totals are rounded to cents now, and the billing docs say so.", 0, FIRST_PATCH),
];

/** Three comments: one on lines, two on whole files. */
export const REVIEW = reviewMessage(
    [
        { path: INVOICE, range: ROUNDING_LINES, text: "This rounds twice. Round once, at the end." },
        { path: LEGACY, text: "Nothing imports this any more. Can it go?" },
        { path: DOCS, text: "Say which currencies this applies to." },
    ],
    1,
);

export const ROUNDS_ONCE = agentReply(
    "Totals are rounded once, at the end, and the unused rounding helper is gone.",
    1,
    filePatch(INVOICE, [
        hunk(38, [
            " export const invoiceTotal = (lines: InvoiceLine[]): number => {",
            "-    const rounded = lines.map((line) => roundToCents(line.amount));",
            "-",
            "-    return roundToCents(rounded.reduce((sum, amount) => sum + amount, 0));",
            "+    return roundToCents(lines.reduce((sum, line) => sum + line.amount, 0));",
            " };",
        ]),
    ]) + filePatch(LEGACY, [hunk(1, ["-export const round = (value: number): number => Math.round(value);"])], "deleted"),
);

export const ADDS_TESTS = agentReply(
    "Added a test for a total whose lines round differently on their own.",
    2,
    filePatch(
        "src/billing/invoice.test.ts",
        [
            hunk(1, [
                '+import { expect, it } from "vitest";',
                "+",
                '+import { invoiceTotal } from "./invoice";',
                "+",
                '+it("rounds the total once", () => {',
                "+    const lines = [{ amount: 0.105 }, { amount: 0.105 }];",
                "+",
                "+    expect(invoiceTotal(lines)).toBe(0.21);",
                "+});",
            ]),
        ],
        "created",
    ),
);

export const HANDLES_REFUNDS = agentReply(
    "Refund lines are subtracted before the total is rounded.",
    3,
    filePatch(INVOICE, [
        hunk(38, [
            " export const invoiceTotal = (lines: InvoiceLine[]): number => {",
            "-    return roundToCents(lines.reduce((sum, line) => sum + line.amount, 0));",
            '+    const signed = lines.map((line) => (line.kind === "refund" ? -line.amount : line.amount));',
            "+",
            "+    return roundToCents(signed.reduce((sum, amount) => sum + amount, 0));",
            " };",
        ]),
    ]),
);

/** A reply whose lines are wider than the dialog. */
/** Lines changed in a word or two, beside each other, and one replaced by a line that shares nothing with it. */
export const CHANGED_WORDS = agentReply(
    "Amounts are rounded once and in the currency of the customer.",
    1,
    filePatch(INVOICE, [
        hunk(21, [
            " export const totalOf = (invoice: Invoice): string => {",
            "-    const amount = Math.round(invoice.net * 100) / 100;",
            "-    if (isSmall && amount !== undefined) {",
            '-    return format(amount, "EUR"); // 👍🏽 agreed',
            "+    const cents = Math.round(invoice.gross * 100) / 100;",
            "+    const label = invoice.customer.name;",
            "+    return format(cents, invoice.currency, { label }); // 👍🏿 agreed",
            " };",
        ]),
        hunk(61, [
            '-    throw new Error("The currency of this invoice is not one that billing supports, so the total was not worked out. Ask finance before you send it again.");',
            '+    throw new BillingError("The currency of this invoice is not one that billing supports yet, so no total was worked out. Ask finance before you send it again.");',
        ]),
    ]),
);

/** Lines moved in by a new condition, one of them changed as well, and a hunk with nothing but whitespace. */
export const MOVED_IN = agentReply(
    "An empty invoice is no longer rounded.",
    1,
    filePatch(INVOICE, [
        hunk(21, [
            " export const totalOf = (invoice: Invoice): string => {",
            "-    const amount = Math.round(invoice.net * 100) / 100;",
            '-    return format(amount, "EUR");',
            "+    if (invoice.lines.length > 0) {",
            "+        const amount = Math.round(invoice.net * 100) / 100;",
            "+        return format(amount, invoice.currency);",
            "+    }",
            " };",
        ]),
        hunk(61, [" const rounded = (amount: number): number => {", "-  return Math.round(amount);", "+    return Math.round(amount);", " };"]),
    ]),
);

export const LONG_LINES = agentReply(
    "The error now names the invoice, the customer and the currency.",
    1,
    filePatch(INVOICE, [
        hunk(61, [
            " if (!SUPPORTED_CURRENCIES.has(invoice.currency)) {",
            '-    throw new Error("Unsupported currency");',
            '+    throw new BillingError(`Invoice ${invoice.number} for ${invoice.customer.name} uses ${invoice.currency}, which billing does not support yet. Supported currencies: ${[...SUPPORTED_CURRENCIES].join(", ")}.`);',
            " }",
        ]),
    ]),
);

/** A diff long enough to be drawn in blocks (`diff-blocks.tsx`): twelve hunks, and its one long line far down. */
export const LARGE_CHANGE = agentReply(
    "Every exchange rate has its own entry now.",
    1,
    filePatch(
        "src/billing/rates.ts",
        Array.from({ length: 12 }, (_, table) =>
            hunk(table * 100 + 1, [
                `+/** ${table === 9 ? "Rates of the provinces that bill in more than one currency, which finance updates by hand on the first of each month and nowhere else." : "Rates."} */`,
                ...Array.from({ length: 49 }, (__, row) => `+rates.set("${String(table)}-${String(row)}", ${String(row / 100)});`),
            ]),
        ),
        "created",
    ),
);

/** A reply that changed too much for its diff to be kept. */
export const NO_DIFF_KEPT = assistantMessage("Regenerated the billing client from the new schema.", 2, {
    hostChanges: {
        files: [
            { added: 2841, path: "src/billing/generated/client.ts", removed: 2390 },
            { added: 12, path: DOCS, removed: 3 },
        ],
        patch: { tooLarge: true },
    },
});

const LONG_FOLDER = "packages/billing-integrations/src/providers/subscriptions/reconciliation";

/** A long review: deep paths, a comment of several lines, the same file twice. */
export const LONG_REVIEW = reviewMessage(
    [
        { path: INVOICE, range: ROUNDING_LINES, text: "This rounds twice. Round once, at the end." },
        {
            path: `${LONG_FOLDER}/reconcile-subscription-invoices-with-provider-events.ts`,
            text: "The retry starts from the first page again after a timeout, so a customer with many invoices never finishes.\nKeep the cursor of the last page that was saved and go on from there, and add a test with three pages.",
        },
        {
            path: `${LONG_FOLDER}/__fixtures__/provider-events-with-partial-refunds-and-credit-notes.json`,
            text: "Take the customer names out of this fixture.",
        },
        { path: INVOICE, text: "The file mixes totals and formatting. Can the formatting move out?" },
        { path: LEGACY, text: "Nothing imports this any more. Can it go?" },
        { path: DOCS, text: "Say which currencies this applies to." },
        { path: "src/billing/currency.ts", text: "Name the unit in `amount`: cents or euros?" },
        { path: "pnpm-lock.yaml", text: "Why did this change?" },
    ],
    1,
);

export const RESUMES_AT_CURSOR = agentReply(
    "A retry goes on from the last saved page.",
    2,
    filePatch(`${LONG_FOLDER}/reconcile-subscription-invoices-with-provider-events.ts`, [
        hunk(84, [
            "-let cursor: string | undefined;",
            "+let cursor = await savedCursor(subscription.id);",
            " ",
            " for (;;) {",
            "     const page = await provider.listEvents({ cursor });",
        ]),
    ]),
);

/** A reply that changed several files, one of them deep in the folders. */
export const SEVERAL_FILES = agentReply(
    "The reconciliation resumes where it stopped, and the billing docs say so.",
    3,
    filePatch(`${LONG_FOLDER}/reconcile-subscription-invoices-with-provider-events.ts`, [
        hunk(84, ["-let cursor: string | undefined;", "+let cursor = await savedCursor(subscription.id);", " ", " for (;;) {"]),
    ]) +
        filePatch(INVOICE, [hunk(12, [" export interface InvoiceLine {", "     amount: number;", "+    cursor?: string;", " }"])]) +
        filePatch("src/billing/saved-cursor.ts", [hunk(1, ["+export const savedCursor = async (id: string) => await store.get(`cursor:${id}`);"])], "created") +
        filePatch(DOCS, [hunk(20, [" ## Reconciliation", " ", "+A retry goes on from the last saved page."])]),
);

/** An agent that reported the edited passages alone: each hunk counts its lines within the passage, and says so. */
export const EDITED_PASSAGES = agentReply(
    "Raised both limits.",
    1,
    `--- a/${INVOICE}\n+++ b/${INVOICE}\n` +
        "@@ -1,1 +1,1 @@ excerpt 1: line numbers are not the file's\n-const maxLines = 100;\n+const maxLines = 200;\n" +
        "@@ -1,1 +1,1 @@ excerpt 2: line numbers are not the file's\n-const maxRefunds = 5;\n+const maxRefunds = 10;\n",
);

const checked = (text: string, order: number, hostCheck: ChatMessage["hostCheck"]): ChatMessage =>
    assistantMessage(text, order, {
        hostChanges: { files: [{ added: 12, path: "src/billing/invoice.ts", removed: 3 }], patch: { tooLarge: true } },
        hostCheck,
    });

/** Replies that changed a file, each with what the turn showed of a check after the change. */
export const CHECK_PASSED = checked("Rounded the total at the end.", 1, { labels: ["pnpm lint", "pnpm test"], result: "passed" });
export const CHECK_FAILED = checked("Added a test for the refund lines.", 2, { labels: ["pnpm test"], result: "failed" });
export const CHECK_NOT_RUN = checked("Renamed the helper.", 3, { labels: [], result: "none" });

const stepped = (text: string, order: number, hostSteps: ChatMessage["hostSteps"]): ChatMessage => assistantMessage(text, order, { hostSteps });

const TOTALS = "Totals are rounded once, at the end. All 9 currencies give the same sum as the payment provider.";

const COMPLETED = { declined: 0, failed: 0, unfinished: 0 };

/** Finished replies of turns that ran tools: one whose calls all completed, one with a failed call, and one with a declined call and no known length. */
export const STEPS_DONE = stepped(TOTALS, 1, { ...COMPLETED, durationMs: 73_000, kinds: { edit: 2, execute: 4, read: 6 } });
export const STEPS_ONE_FAILED = stepped("The refund test still fails on yen.", 2, {
    ...COMPLETED,
    durationMs: 41_000,
    failed: 1,
    kinds: { execute: 1, other: 1, read: 3 },
});
export const STEPS_DECLINED = stepped("I left the helper as it is, as you declined the cleanup.", 3, { ...COMPLETED, declined: 1, kinds: { read: 1 } });
