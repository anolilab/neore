import { describe, expect, it } from "vitest";

import { salientTermsOf, termCount, termIndexOf } from "./search-terms";

describe(termCount, () => {
    const qz = { code: true, tokens: ["qz", "5508"] };

    it("matches an identifier only as a whole run: where it starts and where it ends", () => {
        expect(termCount(termIndexOf("ordered part QZ-5508."), qz)).toBe(1);
        expect(termCount(termIndexOf("serial QZ-5508-9000"), qz)).toBe(0);
        expect(termCount(termIndexOf("AB/QZ-5508"), qz)).toBe(0);
        // Written with a space or no separator, it is the same code; a different or longer one is not.
        expect(termCount(termIndexOf("ordered part QZ 5508"), qz)).toBe(1);
        expect(termCount(termIndexOf("ordered part QZ5508"), qz)).toBe(1);
        expect(termCount(termIndexOf("ordered part AB 5508"), qz)).toBe(0);
        expect(termCount(termIndexOf("serial QZ5508-9000"), { code: true, tokens: ["qz5508"] })).toBe(0);
        expect(termCount(termIndexOf("part QZ, 5508"), qz)).toBe(0);
        // Spelled across spaces it must end there: a next run with a digit is a longer code.
        expect(termCount(termIndexOf("serial QZ 5508 9000"), qz)).toBe(0);
        expect(termCount(termIndexOf("serial QZ 5508 B2"), qz)).toBe(0);
        expect(termCount(termIndexOf("part QZ 5508 arrived"), qz)).toBe(1);
        // A code written right after Chinese or Japanese text is a run of its own, as the index splits it.
        expect(termCount(termIndexOf("错误代码E4012"), { code: true, tokens: ["e4012"] })).toBe(1);
        expect(termCount(termIndexOf("部品番号はE4012です"), { code: true, tokens: ["e4012"] })).toBe(1);
        // A run longer than the index keeps has no tokens: two such runs never match.
        expect(termCount(termIndexOf(`B${"7".repeat(300)}`), { code: true, tokens: [] })).toBe(0);
        // Spelled across any number of spaced runs, digit by digit too; still ending there.
        const locker = { code: true, tokens: ["lk", "4719"] };

        expect(termCount(termIndexOf("locker LK 4 7 1 9 at the station"), locker)).toBe(1);
        expect(termCount(termIndexOf("locker LK 4 7 1 9 2"), locker)).toBe(0);
        expect(termCount(termIndexOf("kit MX RTA 4471"), { code: true, tokens: ["mx", "rta", "4471"] })).toBe(1);
        // A code of digits alone spans at most four spaced runs: digits written apart are a list, not that code.
        const ticket = { code: true, tokens: ["12", "345"] };

        expect(termCount(termIndexOf("steps 1 2 3 4 5"), ticket)).toBe(0);
        expect(termCount(termIndexOf("ticket 12 345"), ticket)).toBe(1);
        expect(termCount(termIndexOf("ticket 1 2 345"), ticket)).toBe(1);
        // Each run that starts a spelling counts, overlapping ones too.
        expect(termCount(termIndexOf("AB AB AB"), { code: true, tokens: ["ab", "ab"] })).toBe(2);
        // And the other way: a longer identifier is not in a row holding the shorter one.
        expect(termCount(termIndexOf("ordered part QZ-5508"), { code: true, tokens: ["qz", "5508", "9000"] })).toBe(0);
    });

    it("matches long codes of repeated letter groups against spaced rows in steps linear in their lengths", () => {
        // Each code spells `b2b2…b2<x>`, and the row `B2 B2 B2 …`: every run starts a spelling that holds for 66 runs.
        const codes = salientTermsOf(["C", "D", "E", "F", "G"].map((end) => `${"B2-".repeat(66)}${end}`).join(" "));
        const memory = `${"B2 ".repeat(166)}row`;
        const row = termIndexOf(memory);

        expect(codes).toHaveLength(5);

        for (const code of codes) {
            const work = { steps: 0 };

            expect(termCount(row, code, work)).toBe(0);
            // Knuth-Morris-Pratt compares each character at most twice; the walk from every run read about 1.1 million here.
            expect(work.steps).toBeLessThanOrEqual(2 * (memory.length + code.term.length));
        }
    });
});

describe(salientTermsOf, () => {
    it("drops an identifier with any part longer than the index keeps", () => {
        expect(salientTermsOf(`code A${"1".repeat(300)}`).some(({ code }) => code)).toBe(false);
        expect(salientTermsOf(`code AB-${"C".repeat(300)}-12`).some(({ code }) => code)).toBe(false);
        expect(salientTermsOf(`code A1-${"1".repeat(300)}`).some(({ code }) => code)).toBe(false);
    });

    it("reads a code written right after Chinese text as the code alone", () => {
        expect(salientTermsOf("错误代码E4012是什么意思").filter(({ code }) => code)).toEqual([{ code: true, term: "e4012", tokens: ["e4012"] }]);
    });

    it("keeps every identifier, two sharing a part included", () => {
        expect(
            salientTermsOf("is it QZ-5508 or AB-5508")
                .filter(({ code }) => code)
                .map(({ term }) => term),
        ).toEqual(["qz5508", "ab5508"]);
    });

    it("leads with an identifier, then the longest word, and puts a year or a count last", () => {
        expect(salientTermsOf("did I order part QZ-5508 in 2019")).toEqual([
            { code: true, term: "qz5508", tokens: ["qz", "5508"] },
            { code: false, term: "order", tokens: ["order"] },
            { code: false, term: "part", tokens: ["part"] },
            { code: false, term: "2019", tokens: ["2019"] },
        ]);
        // A number alone, however long, is an ordinary term.
        expect(salientTermsOf("which parcel ends in 77314")[0]).toMatchObject({ code: false, term: "parcel" });
        expect(salientTermsOf("meet at 5pm")[0]).toMatchObject({ code: false, term: "meet" });
    });

    it.each([
        "in 2019",
        "state-of-the-art-2024 tooling",
        "by end-of-2023",
        "a Wi-Fi-6 router",
        "my mx-rta-4471",
        "from JAN-MAR-2025",
        "open MON-FRI-9",
        "offen MO-FR-9",
        "von MÄRZ-APRIL-2025",
        "a STATE-OF-THE-ART-2024 build",
        "since ABC-DEF-2026-11",
        "3 times",
        "parcel 77314",
        "budget is 15000",
        "back in room 101",
        "part QZ 5508",
        "my NYC 2023 trip",
        "at CES 2024",
        "a BMW 320",
        "since 2026-11",
        "meeting on 2026-11-27",
        "due 27.11.2026",
        "since 11/27/2026",
        "costs 1,299.00",
        "pi is 3.14159",
        "my 21st birthday",
        "ran 100km",
        "a 1080p screen",
    ])("reads %s as no identifier: a number, a date, a decimal, an ordinal or a unit", (searchText) => {
        expect(salientTermsOf(searchText).some(({ code }) => code)).toBe(false);
    });

    it.each([
        ["serial WTU-38817", "wtu38817"],
        ["ECON-204 notes", "econ204"],
        ["boiler E4012", "e4012"],
        ["release v2.3", "v23"],
        ["ticket 12-345", "12345"],
        ["my PS5 controller", "ps5"],
        ["call 555-123-4567", "5551234567"],
        ["part QZ5508", "qz5508"],
        ["fuse kit MX-RTA-4471", "mxrta4471"],
        ["part ABC-DEF-123", "abcdef123"],
        ["part ABC-DEF123", "abcdef123"],
        ["ticket JIRA-1234", "jira1234"],
        ["locker LK-4719", "lk4719"],
        ["kit MX-RTA-2025", "mxrta2025"],
        ["kit ABC-DEF-GHI-12", "abcdefghi12"],
        ["kit MX-JAN-12", "mxjan12"],
        // One letter group is read as on main, a month or weekday name included.
        ["key MAR-4471", "mar4471"],
        ["key DEC-10", "dec10"],
        ["key SA-200", "sa200"],
        ["key DO-1234", "do1234"],
        ["robot R2D2", "r2d2"],
        ["robot R2-D2", "r2d2"],
    ])("reads %s as an identifier", (searchText, term) => {
        expect(salientTermsOf(searchText)[0]).toMatchObject({ code: true, term });
    });
});
