import { describe, expect, it } from "vitest";

import { matchesMailFilter, parseMailFilter } from "./gmail-query";

const matches = (terms: string, message: { sender: string; subject: string }): boolean => {
    const filter = parseMailFilter(terms);

    if (filter === undefined) {
        throw new Error(`not a filter: ${terms}`);
    }

    return matchesMailFilter(filter, message);
};
const ADA = { sender: "Ada <ada@example.com>", subject: "Contract for review" };
const BOB = { sender: "bob@other.org", subject: "Lunch" };

describe("parseMailFilter", () => {
    it.each([
        "from:ada@example.com",
        "from:ada@example.com OR from:bob@other.org",
        "(from:ada OR from:bob) subject:contract",
        'subject:"contract for review"',
        'from:ada subject:"re (2)"',
    ])("reads %s", (terms) => {
        expect(parseMailFilter(terms)).toBeDefined();
    });

    it.each([
        ["a term whose match is in the body, which cannot be told from what Gmail lists", "contract"],
        ["a sender that is the owner's own alias, which Gmail resolves and a message does not say", "from:me"],
        ["a label", "label:important"],
        ["an exclusion", "-from:ada"],
        ["a date", "after:2026/12/01"],
        ["a group that is not closed", "(from:ada"],
        ["a group closed that was not opened", "from:ada) OR (from:bob"],
        ["a quote that is not closed", 'subject:"open'],
        ["an OR with nothing after it", "from:ada OR"],
        ["an empty group", "()"],
        ["nothing", " ".repeat(3)],
    ])("cannot verify %s", (_name, terms) => {
        expect(parseMailFilter(terms)).toBeUndefined();
    });
});

describe("matchesMailFilter", () => {
    it("matches the sender, ignoring case", () => {
        expect(matches("from:ADA@example.com", ADA)).toBe(true);
        expect(matches("from:ada", BOB)).toBe(false);
    });

    it("matches a sender by a whole address, its local part, its domain or a word of its name, not by a longer name that holds it", () => {
        expect(matches("from:alice", { sender: "alice@x.com", subject: "" })).toBe(true);
        expect(matches("from:alice", { sender: "Alice Smith <asmith@x.com>", subject: "" })).toBe(true);
        expect(matches("from:alice", { sender: "malice@other.com", subject: "" })).toBe(false);
        expect(matches("from:alice", { sender: "Malice <malice@other.com>", subject: "" })).toBe(false);
        expect(matches("from:ada", { sender: "notada@example.com", subject: "" })).toBe(false);
        expect(matches("from:ada", { sender: "adam@example.com", subject: "" })).toBe(false);
        expect(matches("from:ada", { sender: "ada.lovelace@example.com", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "Ada <ada@example.com>", subject: "" })).toBe(true);
        expect(matches("from:ada@example.com", { sender: "notada@example.com", subject: "" })).toBe(false);
        expect(matches("from:example.com", { sender: "bob@example.com", subject: "" })).toBe(true);
        expect(matches("from:example.com", { sender: "bob@notexample.com", subject: "" })).toBe(false);
        expect(matches("from:lovelace", { sender: "Ada Lovelace <ada@example.com>", subject: "" })).toBe(true);
        expect(matches('from:"ada lovelace"', { sender: "Ada Lovelace <ada@example.com>", subject: "" })).toBe(true);
    });

    it("offers only the sender it names from a thread that holds two look-alike senders", () => {
        const thread = [
            { sender: "ada@example.com", subject: "Hello" },
            { sender: "notada@example.com", subject: "Hello" },
        ];

        expect(thread.filter((message) => matches("from:ada", message)).map((message) => message.sender)).toEqual(["ada@example.com"]);
    });

    it("matches a whole word of the subject, or a quoted phrase", () => {
        expect(matches("subject:contract", ADA)).toBe(true);
        expect(matches("subject:contr", ADA)).toBe(false);
        expect(matches('subject:"contract for review"', ADA)).toBe(true);
        expect(matches('subject:"review for contract"', ADA)).toBe(false);
    });

    it("needs every term of a run, and either side of an OR, as Gmail does", () => {
        expect(matches("from:ada subject:contract", ADA)).toBe(true);
        expect(matches("from:ada subject:lunch", ADA)).toBe(false);
        expect(matches("from:ada OR from:bob", BOB)).toBe(true);
        expect(matches("from:nobody OR from:alsonobody", BOB)).toBe(false);
        expect(matches("(from:ada OR from:bob) subject:lunch", BOB)).toBe(true);
        expect(matches("(from:ada OR from:bob) subject:lunch", ADA)).toBe(false);
    });
});
