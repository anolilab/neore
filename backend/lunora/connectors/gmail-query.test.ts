import { describe, expect, it } from "vitest";

import { formatMailFilter, matchesMailFilter, parseMailFilter } from "./gmail-query";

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
        expect(matches("from:ada", { sender: "ada.lovelace@example.com", subject: "" })).toBe(true);
        expect(matches("from:ada@example.com", { sender: "Ada <ada@example.com>", subject: "" })).toBe(true);
        expect(matches("from:ada@example.com", { sender: "notada@example.com", subject: "" })).toBe(false);
        expect(matches("from:example.com", { sender: "bob@example.com", subject: "" })).toBe(true);
        expect(matches("from:example.com", { sender: "bob@notexample.com", subject: "" })).toBe(false);
        expect(matches("from:lovelace", { sender: "Ada Lovelace <ada@example.com>", subject: "" })).toBe(true);
        expect(matches('from:"ada lovelace"', { sender: "Ada Lovelace <ada@example.com>", subject: "" })).toBe(true);
    });

    it("matches a sender by the parts Gmail splits it on, so mail the search returned is not dropped by the check", () => {
        expect(matches("from:acme", { sender: "j@acme.com", subject: "" })).toBe(true);
        expect(matches("from:@acme.com", { sender: "j@acme.com", subject: "" })).toBe(true);
        expect(matches("from:acme.com", { sender: "a@mail.acme.com", subject: "" })).toBe(true);
        expect(matches("from:john", { sender: "john.smith@x.com", subject: "" })).toBe(true);
        expect(matches("from:john", { sender: "john-doe@example.com", subject: "" })).toBe(true);
        expect(matches("from:doe", { sender: "john-doe@example.com", subject: "" })).toBe(true);
        expect(matches("from:jo", { sender: "john-doe@example.com", subject: "" })).toBe(false);
        expect(matches("from:acme.com", { sender: "a@notacme.com", subject: "" })).toBe(false);
        expect(matches("from:smith.john", { sender: "john.smith@x.com", subject: "" })).toBe(false);
    });

    it("matches an address or a domain against the sender's address, never its display name, which the sender writes", () => {
        expect(matches("from:ada@example.com", { sender: '"ada@example.com" <evil@x.com>', subject: "" })).toBe(false);
        expect(matches("from:example.com", { sender: "example.com <evil@x.com>", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "Ada Example Com <attacker@evil.org>", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "Ada <ada@example.com>", subject: "" })).toBe(true);
        expect(matches("from:example.com", { sender: "Bob <bob@mail.example.com>", subject: "" })).toBe(true);
        expect(matches("from:ada", { sender: "Ada Lovelace <x@y.org>", subject: "" })).toBe(true);
        // A sender that is neither `Name <address>` nor a bare address has no address to match: an address filter does not match it.
        expect(matches("from:ada@example.com", { sender: "evil ada@example.com", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "ada@example.com <evil@x.com> <>", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: '"ada@example.com" <evil@x.com> (comment)', subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "ada@example.com", subject: "" })).toBe(true);
    });

    it("matches a subject by its words, ignoring the spacing and punctuation between them, as Gmail does", () => {
        const subject = (text: string) => {
            return { sender: "a@b.c", subject: text };
        };

        expect(matches('subject:"weekly report"', subject("Weekly-report"))).toBe(true);
        expect(matches('subject:"weekly report"', subject("Re: Weekly:  report (draft)"))).toBe(true);
        expect(matches("subject:report", subject("Weekly report"))).toBe(true);
        expect(matches('subject:"weekly report"', subject("Report weekly"))).toBe(false);
        expect(matches("subject:port", subject("Weekly report"))).toBe(false);
        expect(parseMailFilter("subject:...")).toBeUndefined();
    });

    it("matches an address as written, a domain by its labels, and not a look-alike that holds the same parts", () => {
        expect(matches("from:ada@example.com", { sender: "other-ada@example.com", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "ada@mail.example.com", subject: "" })).toBe(false);
        expect(matches("from:ada@example.com", { sender: "ADA@Example.com", subject: "" })).toBe(true);
        expect(matches("from:@example.com", { sender: "x@mail.example.com", subject: "" })).toBe(true);
        expect(matches("from:@example.com", { sender: "x@notexample.com", subject: "" })).toBe(false);
        expect(matches("from:example.com", { sender: "x@notexample.com", subject: "" })).toBe(false);
        expect(matches("from:john.smith", { sender: "john.smith@x.com", subject: "" })).toBe(true);
        expect(matches("from:john.smith", { sender: "other-john.smith@x.com", subject: "" })).toBe(true);
    });

    it("reads a subject's accented word the same whether it is written composed or with a combining mark", () => {
        expect(matches("subject:café", { sender: "a@b.c", subject: "Re: Cafe\u{301} menu" })).toBe(true);
        expect(matches("subject:cafe\u{301}", { sender: "a@b.c", subject: "Café" })).toBe(true);
        expect(matches("subject:cafe", { sender: "a@b.c", subject: "Café" })).toBe(false);
    });

    it("cannot verify a sender value that has no part to match", () => {
        expect(parseMailFilter("from:@")).toBeUndefined();
        expect(parseMailFilter('from:" . "')).toBeUndefined();
    });

    it("refuses a quote inside a value that is not quoted, which the saved form could not read back", () => {
        expect(parseMailFilter('from:a"b')).toBeUndefined();
    });

    it("offers only the sender it names from a thread that holds two look-alike senders", () => {
        const thread = [
            { sender: "ada@example.com", subject: "Hello" },
            { sender: "notada@example.com", subject: "Hello" },
        ];

        expect(thread.filter((message) => matches("from:ada", message)).map((message) => message.sender)).toEqual(["ada@example.com"]);
    });

    it("reads an OR before the space around it, as Gmail does, so a message is judged by the filter the owner wrote", () => {
        // Gmail: from:ada AND (subject:contract OR subject:lunch). Grouping the space first would let a message from anyone with a lunch subject through.
        const terms = "from:ada subject:contract OR subject:lunch";

        expect(matches(terms, { sender: "ada@example.com", subject: "Contract" })).toBe(true);
        expect(matches(terms, { sender: "ada@example.com", subject: "Lunch" })).toBe(true);
        expect(matches(terms, { sender: "bob@other.org", subject: "Lunch" })).toBe(false);
        expect(matches("subject:lunch OR subject:contract from:ada", { sender: "bob@other.org", subject: "Lunch" })).toBe(false);
    });

    it("offers only the message that matches the filter, from a thread with two", () => {
        const thread = [
            { sender: "ada@example.com", subject: "Contract" },
            { sender: "bob@other.org", subject: "Lunch" },
        ];

        expect(thread.filter((message) => matches("from:ada subject:contract OR subject:lunch", message)).map((message) => message.sender)).toEqual([
            "ada@example.com",
        ]);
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

describe("formatMailFilter", () => {
    const format = (terms: string): string => {
        const filter = parseMailFilter(terms);

        if (filter === undefined) {
            throw new Error(`not a filter: ${terms}`);
        }

        return formatMailFilter(filter);
    };

    it("writes the filter with every group explicit, so Gmail and the local check read it the same way", () => {
        expect(format("from:ada")).toBe("from:ada");
        expect(format("from:a OR from:b")).toBe("(from:a OR from:b)");
        expect(format("from:ada subject:contract OR subject:lunch")).toBe("(from:ada (subject:contract OR subject:lunch))");
        expect(format("(from:a OR from:b) subject:c")).toBe("((from:a OR from:b) subject:c)");
    });

    it("keeps a quoted value quoted, and a bare one bare", () => {
        expect(format('subject:"re (2)" from:ada')).toBe('(subject:"re (2)" from:ada)');
        expect(format('subject:"contract"')).toBe("subject:contract");
    });

    it("gives a filter that reads back as the same filter", () => {
        const terms = 'from:ada subject:contract OR subject:"for lunch" (from:bob OR from:eve)';
        const once = format(terms);

        expect(format(once)).toBe(once);
    });
});
