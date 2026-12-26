/**
 * The Gmail inbox read fails closed: only a valid, empty envelope means "no mail"; a tool error, a result in another shape,
 * a missing result, a message with no labels and a search too big for one check are failed checks. The client is asked for
 * the two read tools and nothing else, and a failure only the owner can cure is told apart from an outage.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Id } from "../_generated/dataModel";
import { EventCheckError } from "../triggers/event-sources/check-failure";
import {
    GMAIL_INBOX_MAX_ITEMS,
    GMAIL_INBOX_MAX_READ_MESSAGES,
    GMAIL_INBOX_TOOL,
    GMAIL_READ_BUDGET_MS,
    parseSearchThreads,
    parseThreadRead,
    payloadOf,
    readGmailInbox,
    readInboxPages,
    refusedByGmail,
} from "./gmail-feed";
import type { ConnectorGrant } from "./lib/grant-runtime";
import { encryptConnectorTokens } from "./lib/token-crypto";

const mcp = vi.hoisted(() => {
    return { createMCPClient: vi.fn() };
});

// A call's own timer is the real one's length in production; a short one lets a test of a call that never answers run in real time.
vi.mock("../lib/fetch-timeout", async (importActual) => {
    return { ...(await importActual<typeof import("../lib/fetch-timeout")>()), FETCH_TIMEOUT_MS: 50 };
});

vi.mock("@ai-sdk/mcp", () => {
    return { createMCPClient: mcp.createMCPClient };
});

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

const NOW = Date.parse("2026-12-06T12:00:00Z");
const message = (id: string, extra: Record<string, unknown> = {}) => {
    return {
        date: "2026-12-06T08:00:00Z",
        id,
        labelIds: ["INBOX"],
        sender: "ada@example.com",
        snippet: "Hello",
        subject: "Hi",
        viewUrl: "https://mail",
        ...extra,
    };
};
const thread = (id: string, messages: unknown[], messageCount = messages.length) => {
    return { id, messageCount, messages, viewUrl: "https://mail" };
};
const search = (threads: unknown[], extra: Record<string, unknown> = {}) => {
    return { structuredContent: { threads, ...extra } };
};

describe("payloadOf", () => {
    it("takes the structured content, or the JSON in the first text part", () => {
        expect(payloadOf({ structuredContent: { threads: [] } })).toEqual({ threads: [] });
        expect(payloadOf({ content: [{ text: '{"threads":[]}', type: "text" }] })).toEqual({ threads: [] });
    });

    it("throws for a tool error, a missing or unreadable result", () => {
        expect(() => payloadOf({ content: [{ text: "boom", type: "text" }], isError: true })).toThrow(EventCheckError);
        expect(() => payloadOf(null)).toThrow(EventCheckError);
        expect(() => payloadOf({ content: [] })).toThrow(EventCheckError);
        expect(() => payloadOf({ content: [{ text: "not json", type: "text" }] })).toThrow(EventCheckError);
    });

    it.each(["Rate limit exceeded, try again later", "backend error 503", "The service is currently unavailable", "Quota exceeded for this minute"])(
        "reads a tool error that says %s as an outage, which only backs the watcher off",
        (text) => {
            const error = (() => {
                try {
                    return payloadOf({ content: [{ text, type: "text" }], isError: true });
                } catch (error_) {
                    return error_;
                }
            })();

            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(EventCheckError);
        },
    );
});

describe("parseSearchThreads", () => {
    it("fails a page that says part of its answer was left out, even when it also lists threads", () => {
        expect(() => parseSearchThreads({ omittedContent: { omittedReasonCounts: [{ count: 2 }] }, threads: [thread("t1", [message("m1")])] }, NOW)).toThrow(
            EventCheckError,
        );
    });

    it.each([
        ["null", null],
        ["an empty object", {}],
        ["no reasons", { omittedReasonCounts: [] }],
        ["reasons that all count none", { omittedReasonCounts: [{ count: 0 }] }],
    ])("does not take %s as content left out, so a server that always sends the field is not failed", (_name, omittedContent) => {
        expect(parseSearchThreads({ omittedContent, threads: [thread("t1", [message("m1")])] }, NOW).items).toHaveLength(1);
    });

    it("reads a blank internal date as no time, so the date header decides and the message is not hidden as very old", () => {
        const { items } = parseSearchThreads({ threads: [thread("t1", [message("m1", { date: "2026-12-06T08:00:00Z", internalDate: "" })])] }, NOW);

        expect(items.map((item) => item.id)).toEqual(["m1"]);
        expect(() => parseSearchThreads({ threads: [thread("t1", [message("m2", { date: undefined, internalDate: "  " })])] }, NOW)).toThrow(EventCheckError);
    });

    it.each([
        ["blank", ""],
        ["blanks", " ".repeat(3)],
    ])("fails an answer with no threads whose result count is %s, which is not a zero", (_name, resultCountEstimate) => {
        expect(() => parseSearchThreads({ resultCountEstimate }, NOW)).toThrow(EventCheckError);
    });

    it("fails a final page that lists no threads while reporting matches, and follows an empty page that gives a token", () => {
        expect(() => parseSearchThreads({ resultCountEstimate: "12", threads: [] }, NOW)).toThrow(EventCheckError);
        expect(parseSearchThreads({ nextPageToken: "p2", resultCountEstimate: "12", threads: [] }, NOW).nextPageToken).toBe("p2");
        expect(parseSearchThreads({ resultCountEstimate: "0", threads: [] }, NOW).items).toEqual([]);
        expect(parseSearchThreads({ threads: [] }, NOW).items).toEqual([]);
    });

    it("reads an empty envelope as no mail, which Google documents for zero matches", () => {
        expect(parseSearchThreads({}, NOW)).toEqual({ incomplete: [], items: [], reportsMatches: false, threads: [] });
        expect(parseSearchThreads({ resultCountEstimate: "0" }, NOW).items).toEqual([]);
        expect(parseSearchThreads({ threads: [] }, NOW).items).toEqual([]);
    });

    it.each([
        ["omitted content", { omittedContent: { omittedReasonCounts: [{ count: 2 }] } }],
        ["a result count", { resultCountEstimate: "12" }],
        ["a numeric result count", { resultCountEstimate: 3 }],
    ])("fails for a reply with no threads that reports %s, never reading it as an empty inbox", (_name, raw) => {
        expect(() => parseSearchThreads(raw, NOW)).toThrow(EventCheckError);
    });

    it("gives every message of a thread, not only the newest, and marks the person's own", () => {
        const { items } = parseSearchThreads(
            {
                nextPageToken: "p2",
                threads: [thread("t1", [message("m1"), message("m2")]), thread("t2", [message("m3", { labelIds: ["INBOX", "SENT"] })])],
            },
            NOW,
        );

        expect(items.map((item) => [item.id, item.own])).toEqual([
            ["m1", false],
            ["m2", false],
            ["m3", true],
        ]);
    });

    it("reads when a message arrived as a number, from its internal date or else its date", () => {
        const { items } = parseSearchThreads(
            { threads: [thread("t1", [message("a", { internalDate: String(NOW - 1000) }), message("b", { date: "2026-12-06T08:00:00Z" })])] },
            NOW,
        );

        expect(items.map((item) => [item.id, item.receivedAt])).toEqual([
            ["a", NOW - 1000],
            ["b", Date.parse("2026-12-06T08:00:00Z")],
        ]);
    });

    it("fails for an inbox message it cannot date, rather than take it for new", () => {
        expect(() => parseSearchThreads({ threads: [thread("t1", [message("c", { date: "yesterday-ish" })])] }, NOW)).toThrow(EventCheckError);
        expect(() => parseSearchThreads({ threads: [thread("t1", [message("d", { date: undefined })])] }, NOW)).toThrow(EventCheckError);
    });

    it("does not need a date of a message that is not inbox mail, or that is older than the window by its date", () => {
        const old = message("old", { internalDate: String(NOW - GMAIL_INBOX_TOOL.windowMinutes * 60_000 - 1) });
        const { items } = parseSearchThreads({ threads: [thread("t1", [message("archived", { date: undefined, labelIds: [] }), old, message("fresh")])] }, NOW);

        expect(items.map((item) => item.id)).toEqual(["fresh"]);
    });

    it("leaves out a message older than the window the search looks back over", () => {
        const old = message("old", { internalDate: String(NOW - GMAIL_INBOX_TOOL.windowMinutes * 60_000 - 1) });

        expect(parseSearchThreads({ threads: [thread("t1", [old, message("fresh")])] }, NOW).items.map((item) => item.id)).toEqual(["fresh"]);
    });

    it("fails for a message that does not say which labels it has, rather than taking it for inbound mail", () => {
        expect(() => parseSearchThreads({ threads: [thread("t1", [message("m1", { labelIds: undefined })])] }, NOW)).toThrow(EventCheckError);
    });

    it("leaves out a message that is not in the inbox, such as an archived one in a thread that matched through another", () => {
        const { items } = parseSearchThreads(
            { threads: [thread("t1", [message("archived", { labelIds: ["UNREAD"] }), message("none", { labelIds: [] }), message("inbox")])] },
            NOW,
        );

        expect(items.map((item) => item.id)).toEqual(["inbox"]);
    });

    it("calls a thread incomplete whenever its count says more than was given, however old the messages it gave are", () => {
        const older = String(NOW - GMAIL_INBOX_TOOL.windowMinutes * 60_000 - 1);
        const { incomplete } = parseSearchThreads(
            {
                threads: [
                    thread("old-given", [message("o", { internalDate: older })], 3),
                    thread("mixed", [message("p", { internalDate: older }), message("q")], 9),
                    { id: "uncounted-old", messages: [message("r", { internalDate: older }), message("s")] },
                    thread("whole", [message("t", { internalDate: older }), message("u")]),
                ],
            },
            NOW,
        );

        expect(incomplete).toEqual(["old-given", "mixed", "uncounted-old"]);
    });

    it("names the threads whose messages were not all given, or whose count is not known", () => {
        const { incomplete } = parseSearchThreads(
            {
                threads: [
                    thread("whole", [message("a"), message("b")]),
                    thread("partial", [message("c"), message("d")], 9),
                    { id: "uncounted", messages: [message("e")] },
                ],
            },
            NOW,
        );

        expect(incomplete).toEqual(["partial", "uncounted"]);
    });

    it.each([
        ["an answer in another shape", { error: "quota" }],
        ["a thread with no message", { threads: [thread("t1", [])] }],
        ["a message with no id", { threads: [thread("t1", [{ sender: "a" }])] }],
        ["a thread that is not an object", { threads: ["t1"] }],
        ["a result that is not an object", "ok"],
    ])("fails for %s, never reading it as no mail", (_name, raw) => {
        expect(() => parseSearchThreads(raw, NOW)).toThrow(EventCheckError);
    });
});

describe("a thread count that does not match", () => {
    it("sends a thread whose count is not the number of messages given to be read whole, whatever the count is", () => {
        const given = [message("a"), message("b")];

        expect(parseSearchThreads({ threads: [thread("t1", given, 2)] }, NOW).incomplete).toEqual([]);
        expect(parseSearchThreads({ threads: [thread("t1", given, 3)] }, NOW).incomplete).toEqual(["t1"]);
        expect(parseSearchThreads({ threads: [thread("t1", given, 1)] }, NOW).incomplete).toEqual(["t1"]);
        // A count that is no whole number of messages is no count: the thread is read whole, not failed.
        expect(parseSearchThreads({ threads: [thread("t1", given, -1)] }, NOW).incomplete).toEqual(["t1"]);
        expect(parseSearchThreads({ threads: [thread("t1", given, 1.5)] }, NOW).incomplete).toEqual(["t1"]);
    });
});

describe("parseThreadRead", () => {
    it("gives every message of the thread in the window", () => {
        const items = parseThreadRead({ id: "t1", messages: [message("a"), message("b", { labelIds: ["INBOX", "SENT"] })] }, NOW);

        expect(items.map((item) => [item.id, item.own])).toEqual([
            ["a", false],
            ["b", true],
        ]);
    });

    it("fails for an answer in another shape", () => {
        expect(() => parseThreadRead({ error: "x" }, NOW)).toThrow(EventCheckError);
    });

    it("fails a thread whose messages repeat an id, whatever count it claims", () => {
        const MALFORMED = "does not understand";

        // The same shapes with distinct ids are fine, so only the repeated id can be what fails.
        expect(parseSearchThreads({ threads: [thread("t1", [message("m1"), message("m2")])] }, NOW).items).toHaveLength(2);
        expect(parseThreadRead({ id: "t1", messageCount: 2, messages: [message("m1"), message("m2")] }, NOW)).toHaveLength(2);

        expect(() => parseSearchThreads({ threads: [thread("t1", [message("m1"), message("m1")])] }, NOW)).toThrow(MALFORMED);
        expect(() => parseThreadRead({ id: "t1", messageCount: 2, messages: [message("m1"), message("m1")] }, NOW)).toThrow(MALFORMED);
    });

    it("takes any flagged error as an error, a malformed flag included, and not as an empty answer", () => {
        expect(() => payloadOf({ isError: "true", structuredContent: {} })).toThrow(EventCheckError);
        expect(() => payloadOf({ isError: 1, structuredContent: {} })).toThrow(EventCheckError);
        expect(() => payloadOf({ isError: 0, structuredContent: {} })).toThrow(EventCheckError);
        expect(() => payloadOf({ isError: null, structuredContent: {} })).toThrow(EventCheckError);
        expect(payloadOf({ isError: false, structuredContent: { threads: [] } })).toEqual({ threads: [] });
    });

    it("fails a whole read that holds more messages than its own count, as it does one that holds fewer", () => {
        expect(() => parseThreadRead({ id: "t1", messageCount: 1, messages: [message("a"), message("b")] }, NOW)).toThrow(EventCheckError);
    });

    it("fails a whole read with no messages, whether or not it states a count, rather than reading the matched thread as no mail", () => {
        expect(() => parseThreadRead({ id: "t1", messages: [] }, NOW)).toThrow(EventCheckError);
        expect(() => parseThreadRead({ id: "t1", messageCount: 0, messages: [] }, NOW)).toThrow(EventCheckError);
        expect(parseThreadRead({ id: "t1", messages: [message("a")] }, NOW)).toHaveLength(1);
    });

    it("fails a whole read that holds fewer messages than its own count, rather than taking it for the whole thread", () => {
        expect(() => parseThreadRead({ id: "t1", messageCount: 3, messages: [message("a"), message("b")] }, NOW)).toThrow(EventCheckError);
        expect(parseThreadRead({ id: "t1", messageCount: 2, messages: [message("a"), message("b")] }, NOW)).toHaveLength(2);
    });
});

describe("readInboxPages", () => {
    const readers = (searchPages: unknown[], reads: Record<string, unknown> = {}) => {
        const searchThreads = vi.fn();

        for (const page of searchPages) {
            searchThreads.mockResolvedValueOnce(page);
        }

        const getThread = vi.fn(async ({ threadId }: { threadId: string }) => {
            return { structuredContent: reads[threadId] };
        });

        return { getThread, searchThreads };
    };

    it("accepts an empty last page after full ones even though the estimate for the whole search is not zero, and still fails an empty first page", async () => {
        const full = Array.from({ length: 2 }, (_unused, index) => thread(`t${String(index)}`, [message(`m${String(index)}`)]));
        const calls = readers([search(full, { nextPageToken: "p2", resultCountEstimate: "2" }), search([], { resultCountEstimate: "2" })]);

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m0", "m1"]);

        await expect(readInboxPages(readers([search([], { resultCountEstimate: "2" })]), { now: NOW })).rejects.toBeInstanceOf(EventCheckError);

        // A later page with no list at all is malformed, not an empty end.
        const noList = readers([search(full, { nextPageToken: "p2", resultCountEstimate: "2" }), { structuredContent: { resultCountEstimate: "2" } }]);

        await expect(readInboxPages(noList, { now: NOW })).rejects.toBeInstanceOf(EventCheckError);
    });

    it("fails a search that reports matches when no page of it listed a thread, though its first page gave a token to go on", async () => {
        const calls = readers([search([], { nextPageToken: "p2", resultCountEstimate: "12" }), search([], { resultCountEstimate: "12" })]);

        await expect(readInboxPages(calls, { now: NOW })).rejects.toBeInstanceOf(EventCheckError);
        // Matches never reported, or threads listed somewhere, is no failure.
        await expect(readInboxPages(readers([search([], { nextPageToken: "p2" }), search([])]), { now: NOW })).resolves.toEqual([]);
    });

    it("fails a message id given for two threads, in a search and in a whole read, rather than letting one thread overwrite the other", async () => {
        const twice = readers([search([thread("t1", [message("m1")]), thread("t2", [message("m1")])])]);

        await expect(readInboxPages(twice, { now: NOW })).rejects.toThrow("does not understand");

        // The whole read of t2 holds the id that t1 already has.
        const whole = readers([search([thread("t1", [message("m1")]), thread("t2", [message("m2")], 2)])], {
            t2: thread("t2", [message("m1"), message("m2")]),
        });

        await expect(readInboxPages(whole, { now: NOW })).rejects.toThrow("does not understand");

        // The same thread read again with its own ids is no conflict.
        const again = readers([search([thread("t2", [message("m2")], 2)])], { t2: thread("t2", [message("m1"), message("m2")]) });

        const read = await readInboxPages(again, { now: NOW });

        expect(read.map((item) => item.id).toSorted((a, b) => a.localeCompare(b))).toEqual(["m1", "m2"]);
    });

    it("fails a thread read whole that holds more messages than a check may read, however few of them are in the inbox", async () => {
        const archived = (id: string) => message(id, { labelIds: ["ARCHIVED"] });
        const huge = Array.from({ length: GMAIL_INBOX_MAX_READ_MESSAGES + 1 }, (_unused, index) => archived(`h${String(index)}`));

        expect(() => parseThreadRead({ id: "t1", messages: huge }, NOW)).toThrow("More mail matched");
        expect(parseThreadRead({ id: "t1", messages: huge.slice(1) }, NOW)).toEqual([]);

        const half = Math.floor(GMAIL_INBOX_MAX_READ_MESSAGES / 2) + 1;
        const side = (name: string) => Array.from({ length: half }, (_unused, index) => archived(`${name}${String(index)}`));
        const calls = readers([search([thread("a", [message("a-seen")], half), thread("b", [message("b-seen")], half)])], {
            a: thread("a", side("a")),
            b: thread("b", side("b")),
        });

        // Each thread is within the limit alone; together they are past it.
        await expect(readInboxPages(calls, { now: NOW })).rejects.toThrow("More mail matched");
    });

    it("fails a check only when a subject the tool left out decides whether the message matches", async () => {
        const subjectless = { ...message("m1"), subject: undefined };
        const calls = () => readers([search([thread("t1", [subjectless])])]);

        await expect(readInboxPages(calls(), { filter: "subject:contract", now: NOW })).rejects.toThrow("subject of a message");
        // Terms about the sender only, and no terms, do not need it.
        const bySender = await readInboxPages(calls(), { filter: "from:ada", now: NOW });
        const unfiltered = await readInboxPages(calls(), { now: NOW });

        expect(bySender.map((item) => item.id)).toEqual(["m1"]);
        expect(unfiltered.map((item) => item.id)).toEqual(["m1"]);
        // No subject could make it match when the sender already rules it out: it is left out, and the check goes on. When the other branch matches, the subject is not needed.
        expect(await readInboxPages(calls(), { filter: "from:bob subject:contract", now: NOW })).toEqual([]);
        const either = await readInboxPages(calls(), { filter: "subject:contract OR from:ada", now: NOW });

        expect(either.map((item) => item.id)).toEqual(["m1"]);
        // An empty subject is a subject.
        const empty = readers([search([thread("t1", [message("m1", { subject: "" })])])]);

        expect(await readInboxPages(empty, { filter: "subject:contract", now: NOW })).toEqual([]);

        // A thread read whole is held to the same.
        const whole = readers([search([thread("t1", [message("m1")], 2)])], {
            t1: thread("t1", [message("m1"), { ...message("m3"), subject: undefined }, message("m2", { subject: "Contract" })]),
        });

        await expect(readInboxPages(whole, { filter: "subject:contract", now: NOW })).rejects.toThrow("subject of a message");
    });

    it("reads past an empty page that still has a next token", async () => {
        const calls = readers([{ structuredContent: { nextPageToken: "p2", threads: [] } }, search([thread("t1", [message("m1")])])]);

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1"]);
        expect(calls.searchThreads).toHaveBeenNthCalledWith(1, { query: GMAIL_INBOX_TOOL.query });
        expect(calls.searchThreads).toHaveBeenNthCalledWith(2, { pageToken: "p2", query: GMAIL_INBOX_TOOL.query });
    });

    it("stops with an ordinary error, not a counted failure, when the read has used its time before a call", async () => {
        const calls = readers([search([])]);
        const read = readInboxPages(calls, { deadline: Date.now() - 1, now: NOW });

        await expect(read).rejects.toThrow("too slowly");
        await expect(read).rejects.not.toBeInstanceOf(EventCheckError);
        expect(calls.searchThreads).not.toHaveBeenCalled();
    });

    it("stops between pages once the time is used, instead of reading on past what one check is given", async () => {
        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            const calls = readers([]);

            calls.searchThreads.mockImplementationOnce(async () => {
                vi.setSystemTime(NOW + 1000);

                return { structuredContent: { nextPageToken: "p2", threads: [] } };
            });

            await expect(readInboxPages(calls, { deadline: NOW + 500, now: NOW })).rejects.toThrow("too slowly");
            expect(calls.searchThreads).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("groups the owner's search terms under the fixed bound, so an OR in them cannot drop it", async () => {
        const calls = readers([search([])]);

        await readInboxPages(calls, { filter: " from:a@b.c OR from:d@e.f ", now: NOW });

        expect(calls.searchThreads).toHaveBeenCalledWith({ query: `${GMAIL_INBOX_TOOL.query} (from:a@b.c OR from:d@e.f)` });
    });

    it("offers only the messages that are in the inbox and match the owner's terms, though the whole thread matched through one", async () => {
        const calls = readers([
            search([
                thread("t1", [
                    message("match", { sender: "ada@example.com", subject: "Contract" }),
                    message("other-sender", { sender: "bob@other.org", subject: "Contract" }),
                    message("archived", { labelIds: [], sender: "ada@example.com" }),
                ]),
            ]),
        ]);

        const items = await readInboxPages(calls, { filter: "from:ada", now: NOW });

        expect(items.map((item) => item.id)).toEqual(["match"]);
    });

    it("applies the owner's terms to the messages of a thread read whole as well", async () => {
        const whole = thread("t1", [message("a", { sender: "ada@example.com" }), message("b", { sender: "bob@other.org" })]);
        const calls = readers([search([thread("t1", [message("a", { sender: "ada@example.com" })], 2)])], { t1: whole });

        const items = await readInboxPages(calls, { filter: "from:ada", now: NOW });

        expect(items.map((item) => item.id)).toEqual(["a"]);
    });

    it("fails for an inbox message with no usable date in a thread that was read whole, and does not offer it as new", async () => {
        const whole = thread("t1", [message("undated", { date: "unknown" }), message("recent")]);
        const calls = readers([search([thread("t1", [message("recent")], 2)])], { t1: whole });

        await expect(readInboxPages(calls, { now: NOW })).rejects.toThrow(EventCheckError);
    });

    it("judges a thread's messages by the owner's filter with an OR before the space, and sends Gmail the same explicit grouping", async () => {
        const calls = readers([
            search([
                thread("t1", [
                    message("ada-contract", { sender: "ada@example.com", subject: "Contract" }),
                    message("bob-lunch", { sender: "bob@other.org", subject: "Lunch" }),
                ]),
            ]),
        ]);

        const items = await readInboxPages(calls, { filter: "from:ada subject:contract OR subject:lunch", now: NOW });

        expect(items.map((item) => item.id)).toEqual(["ada-contract"]);
        expect(calls.searchThreads).toHaveBeenCalledWith({ query: `${GMAIL_INBOX_TOOL.query} (from:ada (subject:contract OR subject:lunch))` });
    });

    it("fails for terms that cannot be checked per message, which a saved watcher cannot have", async () => {
        await expect(readInboxPages(readers([search([thread("t1", [message("m1")])])]), { filter: "contract", now: NOW })).rejects.toThrow(EventCheckError);
    });

    it("reads a thread whose search result holds an old message and leaves a newer one out, and offers the newer one", async () => {
        const older = String(NOW - GMAIL_INBOX_TOOL.windowMinutes * 60_000 - 1);
        const given = message("old", { internalDate: older });
        const whole = thread("t1", [given, message("newer-1"), message("newer-2")]);
        const calls = readers([search([thread("t1", [given], 3)])], { t1: whole });

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["newer-1", "newer-2"]);
        expect(calls.getThread).toHaveBeenCalledWith({ threadId: "t1" });
    });

    it("reads no thread whose count equals the messages it gave", async () => {
        const calls = readers([search([thread("t1", [message("a"), message("b")]), thread("t2", [message("c")], 1)])]);

        await readInboxPages(calls, { now: NOW });

        expect(calls.getThread).not.toHaveBeenCalled();
    });

    it("reads as many long threads as the page budget scales to, and fails past that rather than leave messages out", async () => {
        expect(GMAIL_INBOX_TOOL.maxThreadReads).toBe(GMAIL_INBOX_TOOL.maxPages * 10);

        const threads = (count: number) => Array.from({ length: count }, (_unused, index) => thread(`t${String(index)}`, [message(`m${String(index)}`)], 3));
        const getThread = vi.fn(async ({ threadId }: { threadId: string }) => {
            return { structuredContent: thread(threadId, [message(`${threadId}-read`)]) };
        });

        await expect(
            readInboxPages({ getThread, searchThreads: vi.fn(async () => search(threads(GMAIL_INBOX_TOOL.maxThreadReads))) }, { now: NOW }),
        ).resolves.toBeDefined();
        expect(getThread).toHaveBeenCalledTimes(GMAIL_INBOX_TOOL.maxThreadReads);

        getThread.mockClear();
        await expect(
            readInboxPages({ getThread, searchThreads: vi.fn(async () => search(threads(GMAIL_INBOX_TOOL.maxThreadReads + 1))) }, { now: NOW }),
        ).rejects.toThrow("More mail matched");
    });

    it("hands over two inbound messages that arrived in one thread between checks", async () => {
        const calls = readers([search([thread("t1", [message("m1"), message("m2")])])]);

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => [item.id, item.own])).toEqual([
            ["m1", false],
            ["m2", false],
        ]);
        expect(calls.getThread).not.toHaveBeenCalled();
    });

    it("keeps nothing of a partial thread but what its whole read gives, so a message that has left the inbox since does not reach the firing", async () => {
        const archived = message("m2", { labelIds: ["INBOX"] });
        const gone = message("m2", { labelIds: ["ARCHIVE"] });
        const calls = readers([search([thread("t1", [message("m1"), archived], 3)])], { t1: thread("t1", [message("m1"), gone, message("m3")]) });

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1", "m3"]);
    });

    it("fails a whole read that is for another thread than the one asked for", async () => {
        const calls = readers([search([thread("t1", [message("m1")], 2)])], { t1: thread("t2", [message("m1"), message("m2")]) });

        await expect(readInboxPages(calls, { now: NOW })).rejects.toBeInstanceOf(EventCheckError);
    });

    it("reads a thread again when it comes up on a later page with a message its whole read did not have, so mail that arrived since is not lost", async () => {
        const first = thread("t1", [message("m1")], 2);
        const later = thread("t1", [message("m1"), message("m3")], 3);
        const getThread = vi
            .fn()
            .mockResolvedValueOnce({ structuredContent: thread("t1", [message("m1"), message("m2")]) })
            .mockResolvedValueOnce({ structuredContent: thread("t1", [message("m1"), message("m2"), message("m3")]) });
        const calls = { getThread, searchThreads: readers([search([first], { nextPageToken: "p2" }), search([later])]).searchThreads };
        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id).toSorted((a, b) => a.localeCompare(b))).toEqual(["m1", "m2", "m3"]);
        expect(calls.getThread).toHaveBeenCalledTimes(2);
    });

    it("reads a repeated thread again when its count is no usable number, and does not skip it as one the count says is smaller", async () => {
        const getThread = vi.fn(async () => {
            return { structuredContent: thread("t1", [message("m1"), message("m2")]) };
        });
        const calls = {
            getThread,
            searchThreads: readers([search([thread("t1", [message("m1")], 2)], { nextPageToken: "p2" }), search([thread("t1", [message("m1")], -1)])])
                .searchThreads,
        };

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1", "m2"]);
        expect(getThread).toHaveBeenCalledTimes(2);
    });

    it("reads a repeated thread again when the search says it has more messages than its whole read showed, though its sample holds nothing new", async () => {
        const sample = thread("t1", [message("m1")], 3);
        const getThread = vi
            .fn()
            .mockResolvedValueOnce({ structuredContent: thread("t1", [message("m1"), message("m2")]) })
            .mockResolvedValueOnce({ structuredContent: thread("t1", [message("m1"), message("m2"), message("m3")]) });
        const calls = {
            getThread,
            searchThreads: readers([search([thread("t1", [message("m1")], 2)], { nextPageToken: "p2" }), search([sample])]).searchThreads,
        };

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1", "m2", "m3"]);
        expect(getThread).toHaveBeenCalledTimes(2);
    });

    it("does not add a message back from a later complete result when the thread's whole read showed it had left the inbox", async () => {
        const stale = thread("t1", [message("m1"), message("m2")], 2);
        const whole = thread("t1", [message("m1"), message("m2", { labelIds: ["ARCHIVE"] }), message("m3")]);
        const calls = readers([search([thread("t1", [message("m1")], 3)], { nextPageToken: "p2" }), search([stale])], { t1: whole });

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1", "m3"]);
        expect(calls.getThread).toHaveBeenCalledTimes(1);
    });

    it("reads a thread once, and counts it once, when it comes up on two pages", async () => {
        const partial = thread("t1", [message("m1")], 2);
        const calls = readers([search([partial], { nextPageToken: "p2" }), search([partial])], { t1: thread("t1", [message("m1"), message("m2")]) });

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => item.id)).toEqual(["m1", "m2"]);
        expect(calls.getThread).toHaveBeenCalledTimes(1);
    });

    it("reads the whole thread when the search gave only some of its messages, so the owner's reply last hides nothing", async () => {
        const sent = message("m3", { labelIds: ["INBOX", "SENT"] });
        const whole = thread("t1", [message("m1"), message("m2"), sent]);
        const calls = readers([search([thread("t1", [sent], 3)])], { t1: whole });

        const items = await readInboxPages(calls, { now: NOW });

        expect(items.map((item) => [item.id, item.own])).toEqual([
            ["m1", false],
            ["m2", false],
            ["m3", true],
        ]);
        expect(calls.getThread).toHaveBeenCalledWith({ threadId: "t1" });
    });

    it("fails, rather than return a partial list, when the page budget runs out", async () => {
        const searchThreads = vi.fn(async () => search([thread("t", [message("m")])], { nextPageToken: "more" }));

        await expect(readInboxPages({ getThread: vi.fn(), searchThreads }, { now: NOW })).rejects.toThrow("More mail matched");
        expect(searchThreads).toHaveBeenCalledTimes(GMAIL_INBOX_TOOL.maxPages);
    });

    it("fails when more threads need a read than one check allows, and when there is more mail than the cursor can hold", async () => {
        const threads = Array.from({ length: GMAIL_INBOX_TOOL.maxThreadReads + 1 }, (_unused, index) =>
            thread(`t${String(index)}`, [message(`m${String(index)}`)], 3),
        );
        const getThread = vi.fn(async ({ threadId }: { threadId: string }) => {
            return { structuredContent: thread(threadId, [message(`${threadId}-read`)]) };
        });

        await expect(readInboxPages({ getThread, searchThreads: vi.fn(async () => search(threads)) }, { now: NOW })).rejects.toThrow("More mail matched");
        expect(getThread).toHaveBeenCalledTimes(GMAIL_INBOX_TOOL.maxThreadReads);

        const many = Array.from({ length: GMAIL_INBOX_MAX_ITEMS + 1 }, (_unused, index) => thread(`t${String(index)}`, [message(`m${String(index)}`)]));

        await expect(readInboxPages({ getThread: vi.fn(), searchThreads: vi.fn(async () => search(many)) }, { now: NOW })).rejects.toThrow("More mail matched");
    });

    it("lets a tool error through as a failure", async () => {
        await expect(
            readInboxPages(
                {
                    getThread: vi.fn(),
                    searchThreads: async () => {
                        return { isError: true };
                    },
                },
                { now: NOW },
            ),
        ).rejects.toThrow(EventCheckError);
    });
});

describe("refusedByGmail", () => {
    it.each([
        ["a missing scope", { statusCode: 403 }],
        ["a missing resource", { status: 404 }],
        ["a token refused after a refresh", { statusCode: 401 }],
        ["a method the server does not have", { code: -32_601 }],
        ["arguments the server does not accept", { code: -32_602 }],
        ["a refusal one level down the cause chain", { cause: { statusCode: 400 } }],
    ])("tells the owner of %s, which only the owner can cure", (_name, fields) => {
        const error = refusedByGmail(Object.assign(new Error("x"), fields));

        expect(error).toBeInstanceOf(EventCheckError);
        expect(error).toMatchObject({ permanent: false });
    });

    it.each([
        ["a timeout", { statusCode: 408 }],
        ["a request too early", { statusCode: 425 }],
        ["a rate limit", { statusCode: 429 }],
        ["a server error", { statusCode: 503 }],
        ["a JSON-RPC internal error", { code: -32_603 }],
        ["a server-defined JSON-RPC error", { code: -32_001 }],
        ["a network failure", {}],
    ])("leaves %s an outage, which only backs the watcher off", (_name, fields) => {
        expect(refusedByGmail(Object.assign(new Error("fetch failed"), fields))).toBeUndefined();
    });

    it.each([
        ["a rate limit", "Rate Limit Exceeded"],
        ["a per-user limit", "userRateLimitExceeded"],
        ["an exhausted quota", "Quota exceeded for quota metric 'Queries'"],
        ["a daily limit", "dailyLimitExceeded"],
    ])("leaves a 403 that says %s an outage, not a refusal the owner can fix", (_name, text) => {
        expect(refusedByGmail(Object.assign(new Error(text), { statusCode: 403 }))).toBeUndefined();
        // Said one level down, by the error that was wrapped.
        expect(refusedByGmail(new Error("failed", { cause: Object.assign(new Error(text), { status: 403 }) }))).toBeUndefined();
        // The 403 on the outer error and the limit said only by the error it wraps.
        const outer = Object.assign(new Error("failed", { cause: new Error(text) }), { statusCode: 403 });

        expect(refusedByGmail(outer)).toBeUndefined();
        // The same words on another 4xx are not a limit.
        expect(refusedByGmail(Object.assign(new Error(text), { statusCode: 400 }))).toBeInstanceOf(EventCheckError);
    });
});

describe("readGmailInbox", () => {
    const grantFor = async (overrides: Partial<ConnectorGrant> = {}): Promise<ConnectorGrant> => {
        return {
            encryptedTokens: await encryptConnectorTokens({ accessToken: "access" }),
            hasRefreshToken: false,
            mcpProtocol: "http",
            mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1",
            name: "Gmail",
            oauthClient: {
                clientId: "cid",
                clientSource: "dcr",
                issuer: "https://accounts.google.com",
                resource: "https://gmailmcp.googleapis.com/mcp/v1",
                tokenEndpoint: "https://oauth2.googleapis.com/token",
                tokenEndpointAuthMethod: "none",
            },
            ref: { id: "conn-1" as Id<"userConnectors">, table: "userConnectors" },
            slug: "gmail",
            ...overrides,
        };
    };
    /** The first read lists the grants; a failed refresh then reads the stored token (none) and lists the grants again (`later`). */
    const ctxWith = (grants: ConnectorGrant[], later: unknown[] = []) =>
        ({
            runMutation: vi.fn(async () => null),
            runQuery: vi.fn().mockResolvedValueOnce(grants).mockResolvedValueOnce(null).mockResolvedValue(later),
        }) as never;
    const clientAnswering = (execute: ReturnType<typeof vi.fn>, readThread: ReturnType<typeof vi.fn> = vi.fn()) => {
        const close = vi.fn(async () => {});
        const tools = vi.fn(async () => {
            return { [GMAIL_INBOX_TOOL.name]: { execute }, [GMAIL_INBOX_TOOL.readThreadTool]: { execute: readThread } };
        });

        mcp.createMCPClient.mockResolvedValue({ close, tools });

        return { close, tools };
    };
    const read = async (grants?: ConnectorGrant[], later?: unknown[]) =>
        await readGmailInbox(ctxWith(grants ?? [await grantFor()], later), "user-a", { connectionId: "conn-1", now: NOW });
    const failing = (error: Error) =>
        vi.fn(async () => {
            throw error;
        });

    beforeEach(() => {
        mcp.createMCPClient.mockReset();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("ends a search that never answers at its own timer, with an ordinary error, whatever an abort signal does", async () => {
        clientAnswering(vi.fn(() => new Promise(() => {})));

        const error = await read().catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(EventCheckError);
        expect((error as Error).message).toContain("did not answer in time");
    });

    it("does not go on to sign in or read once the time is used, when a step comes back after the check has been answered", async () => {
        const grants = [await grantFor()];

        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            const late = {
                runMutation: vi.fn(async () => null),
                runQuery: vi.fn(async () => {
                    vi.setSystemTime(NOW + GMAIL_READ_BUDGET_MS + 1);

                    return grants;
                }),
            } as never;

            const error = await readGmailInbox(late, "user-a", { connectionId: "conn-1", now: NOW }).catch((error_: unknown) => error_);

            expect((error as Error).message).toContain("too slowly");
            expect(mcp.createMCPClient).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not list the tools of a client that came up after the time was used, and closes it", async () => {
        const grants = [await grantFor()];
        const close = vi.fn(async () => {});
        const tools = vi.fn(async () => {
            return {};
        });

        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            mcp.createMCPClient.mockImplementation(async () => {
                vi.setSystemTime(NOW + GMAIL_READ_BUDGET_MS + 1);

                return { close, tools };
            });

            const error = await readGmailInbox(ctxWith(grants), "user-a", { connectionId: "conn-1", now: NOW }).catch((error_: unknown) => error_);

            expect((error as Error).message).toContain("too slowly");
            expect(tools).not.toHaveBeenCalled();
            expect(close).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("closes a client that finishes coming up after the wait for it was given up, so a slow connection is not left open", async () => {
        const grants = [await grantFor()];
        const close = vi.fn(async () => {});

        // The client comes up only when the test says so, after the wait for it has been given up.
        const clientUp = Promise.withResolvers<unknown>();

        mcp.createMCPClient.mockImplementation(async () => await clientUp.promise);

        const error = await readGmailInbox(ctxWith(grants), "user-a", { connectionId: "conn-1", now: NOW }).catch((error_: unknown) => error_);

        expect((error as Error).message).toContain("did not answer in time");
        expect(close).not.toHaveBeenCalled();

        clientUp.resolve({ close, tools: vi.fn() });
        // One macrotask later every queued microtask, the late close included, has run.
        await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(close).toHaveBeenCalledTimes(1);
    });

    it("does not start a token renewal for a check whose time is already used, when a call is refused after it", async () => {
        const grants = [await grantFor()];

        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            clientAnswering(
                vi.fn(async () => {
                    vi.setSystemTime(NOW + GMAIL_READ_BUDGET_MS + 1);

                    throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
                }),
            );

            const error = await readGmailInbox(ctxWith(grants), "user-a", { connectionId: "conn-1", now: NOW }).catch((error_: unknown) => error_);

            expect((error as Error).message).toContain("too slowly");
            expect(mcp.createMCPClient).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not search once the tool list came back after the time was used, and closes the client", async () => {
        const grants = [await grantFor()];
        const searched = vi.fn(async () => {
            return { structuredContent: { threads: [] } };
        });
        const close = vi.fn(async () => {});
        const tools = vi.fn(async () => {
            vi.setSystemTime(NOW + GMAIL_READ_BUDGET_MS + 1);

            return { [GMAIL_INBOX_TOOL.name]: { execute: searched }, [GMAIL_INBOX_TOOL.readThreadTool]: { execute: vi.fn() } };
        });

        vi.useFakeTimers({ now: NOW, toFake: ["Date"] });

        try {
            mcp.createMCPClient.mockResolvedValue({ close, tools });

            const error = await readGmailInbox(ctxWith(grants), "user-a", { connectionId: "conn-1", now: NOW }).catch((error_: unknown) => error_);

            expect((error as Error).message).toContain("too slowly");
            expect(searched).not.toHaveBeenCalled();
            expect(close).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("ends a read whose sign-in never answers when the whole read's time is used, with an ordinary error", async () => {
        const stalled = { runMutation: vi.fn(async () => null), runQuery: vi.fn(() => new Promise(() => {})) } as never;

        vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });

        try {
            const outcome = readGmailInbox(stalled, "user-a", { connectionId: "conn-1", now: NOW }).catch((error: unknown) => error);

            await vi.advanceTimersByTimeAsync(GMAIL_READ_BUDGET_MS + 1);

            const error = await outcome;

            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(EventCheckError);
            expect((error as Error).message).toContain("too slowly");
        } finally {
            vi.useRealTimers();
        }
    });

    it("asks the client for the two read tools and nothing else, and closes it", async () => {
        const execute = vi.fn(async () => search([thread("t1", [message("m1")])]));
        const { close, tools } = clientAnswering(execute);

        const items = await read();

        expect(items.map((item) => item.id)).toEqual(["m1"]);

        const [{ schemas }] = tools.mock.calls[0] as unknown as [{ schemas: Record<string, unknown> }];

        expect(Object.keys(schemas).toSorted((a, b) => a.localeCompare(b))).toEqual(["get_thread", "search_threads"]);
        expect(execute).toHaveBeenCalledWith(
            { pageSize: GMAIL_INBOX_TOOL.pageSize, query: GMAIL_INBOX_TOOL.query, view: GMAIL_INBOX_TOOL.view },
            expect.objectContaining({ abortSignal: expect.anything() }),
        );
        expect(close).toHaveBeenCalledTimes(1);
    });

    it("reads a thread whose messages the search did not all give, with the thread tool", async () => {
        const readThread = vi.fn(async () => {
            return { structuredContent: thread("t1", [message("m1"), message("m2")]) };
        });

        clientAnswering(
            vi.fn(async () => search([thread("t1", [message("m2")], 2)])),
            readThread,
        );

        const items = await read();

        expect(items.map((item) => item.id)).toEqual(["m1", "m2"]);
        expect(readThread).toHaveBeenCalledWith(
            { messageFormat: GMAIL_INBOX_TOOL.messageFormat, threadId: "t1" },
            expect.objectContaining({ abortSignal: expect.anything() }),
        );
    });

    it("sends the person's own token as the bearer", async () => {
        clientAnswering(
            vi.fn(async () => {
                return { structuredContent: {} };
            }),
        );

        await read();

        expect(mcp.createMCPClient).toHaveBeenCalledWith({
            transport: expect.objectContaining({
                headers: { Authorization: "Bearer access" },
                type: "http",
                url: "https://gmailmcp.googleapis.com/mcp/v1",
            }) as unknown,
        });
    });

    it.each([
        ["a connection that is gone", []],
        ["another connection of the same person", [{ ref: { id: "conn-2", table: "userConnectors" } }]],
        ["a connection to another provider", [{ slug: "notion" }]],
    ])("is a permanent failure for %s, and reads nothing", async (_name, overrides) => {
        const grants = await Promise.all(overrides.map(async (override) => await grantFor(override as Partial<ConnectorGrant>)));

        await expect(read(grants)).rejects.toMatchObject({ name: "EventCheckError", permanent: true });
        expect(mcp.createMCPClient).not.toHaveBeenCalled();
    });

    it("is a failed check, not a quiet one, when the tool reports an error", async () => {
        clientAnswering(
            vi.fn(async () => {
                return { content: [{ text: "denied", type: "text" }], isError: true };
            }),
        );

        await expect(read()).rejects.toMatchObject({ name: "EventCheckError", permanent: false });
    });

    it.each([
        ["a missing scope", Object.assign(new Error("Forbidden"), { statusCode: 403 })],
        ["a missing endpoint", Object.assign(new Error("Not Found"), { statusCode: 404 })],
        ["a method the server lacks", Object.assign(new Error("Method not found"), { code: -32_601 })],
        ["arguments it refuses", Object.assign(new Error("Invalid params"), { code: -32_602 })],
    ])("counts %s toward the pause, so the owner is told instead of the check retrying for ever", async (_name, error) => {
        clientAnswering(failing(error));

        await expect(read()).rejects.toMatchObject({ name: "EventCheckError", permanent: false });
    });

    it.each([
        ["a rate limit", Object.assign(new Error("Too Many Requests"), { statusCode: 429 }), "Too Many Requests"],
        ["a server error", Object.assign(new Error("Bad Gateway"), { statusCode: 502 }), "Bad Gateway"],
        ["an internal JSON-RPC error", Object.assign(new Error("Internal error"), { code: -32_603 }), "Internal error"],
        ["a network failure", new Error("fetch failed"), "fetch failed"],
    ])("leaves %s an ordinary error, which only backs the watcher off, with fixed text and the original only as its cause", async (_name, error, message_) => {
        clientAnswering(failing(error));

        const caught = await read().catch((error_: unknown) => error_);

        expect(caught).toBeInstanceOf(Error);
        expect(caught).not.toBeInstanceOf(EventCheckError);
        // The transport's words can quote what it was reading, and this error is stored and shown: they are kept as the cause, not the message.
        expect(caught).toHaveProperty("message", "Gmail could not be read just now.");
        expect(caught).toHaveProperty("cause.message", message_);
    });

    it("is permanent when the token is refused and cannot be renewed", async () => {
        clientAnswering(failing(Object.assign(new Error("Unauthorized"), { statusCode: 401 })));

        await expect(read()).rejects.toMatchObject({ name: "EventCheckError", permanent: true });
    });

    it("is not permanent when the token cannot be renewed only because the token endpoint is down", async () => {
        clientAnswering(failing(Object.assign(new Error("Unauthorized"), { statusCode: 401 })));
        const grant = await grantFor();
        const error = await read([grant], [{ ...grant, status: "error" }]).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(EventCheckError);
        expect(error).toHaveProperty("message", "Reconnect Gmail in Settings → Connectors");
    });

    it("backs off, as an ordinary error, when the sign-in that is due cannot be refreshed because the token endpoint is down", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("token endpoint down");
            }),
        );
        const grant = await grantFor({
            encryptedTokens: await encryptConnectorTokens({ accessToken: "old", refreshToken: "refresh" }),
            hasRefreshToken: true,
            tokenExpiresAt: 1,
        });
        const error = await read([grant]).catch((error_: unknown) => error_);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(EventCheckError);
        expect(error).toHaveProperty("message", "Gmail could not be signed in to just now.");
        expect(mcp.createMCPClient).not.toHaveBeenCalled();
    });
});
