import { quotePullRequestLines } from "@neore/client-runtime";
import { describe, expect, it } from "vitest";

import { fitsPage, fitsPullRequestPage, MAX_PAGE_CHARS, withPages, withPullRequestPage } from "./pull-request-page";

const URL = "https://github.com/octo/hello/pull/12";
const SPOT = {
    classes: "a".repeat(120),
    height: 1,
    id: "i".repeat(80),
    kind: "element" as const,
    name: "",
    path: "p".repeat(300),
    role: "button",
    tag: "button",
    testId: "t".repeat(80),
    text: "",
    width: 1,
};
const quote = (line = "+one") =>
    quotePullRequestLines({ sha: "abcdef0", url: URL }, "src/a.ts", { from: 1, hunk: "@@ -0,0 +1 @@", lineIds: [], quoted: [line], side: "new", to: 1 });

describe("the page a message with lines of a pull request is sent with", () => {
    it("holds the lines, and the prompt only what the person wrote", () => {
        expect(withPullRequestPage(`${quote()}\n\nwhy?`)).toEqual({
            pageContext: { text: quote(), title: "Lines of a change", url: URL },
            prompt: "why?",
        });
        expect(withPullRequestPage("why?")).toEqual({ prompt: "why?" });
    });

    it("leaves a message that is nothing but lines some words to send", () => {
        expect(withPullRequestPage(quote()).prompt).toBe("Look at the attached lines.");
    });

    it("names an address the server takes when the quote's own was edited away", () => {
        expect(withPullRequestPage(quote().replace(URL, "nowhere")).pageContext?.url).toBe("https://unknown.invalid/");
    });

    it("is all of a queued message whose lines are no longer to be told from the rest", () => {
        expect(withPullRequestPage("+one\nwhy?", URL)).toEqual({
            pageContext: { text: "+one\nwhy?", title: "Lines of a change", url: URL },
            prompt: "+one\nwhy?",
        });
    });

    it("is one page with what the draft's attachments bring, and neither is cut", () => {
        const notes = { text: "Picture 1, on https://shop.example/", title: "Cart", url: "https://shop.example/" };

        expect(withPages(`${quote()}\n\nwhy?`, undefined, notes)).toEqual({
            pageContext: { text: `${quote()}\n\n${notes.text}`, title: "Lines of a change", url: URL },
            prompt: "why?",
        });
        expect(withPages("why?", undefined, notes)).toEqual({ pageContext: notes, prompt: "why?" });
        expect(withPages("why?", undefined, undefined)).toEqual({ prompt: "why?" });
    });

    it("counts the lines and the notes of a draft together against the one page", () => {
        const long = "a".repeat(MAX_PAGE_CHARS - 1000);
        const notes = [
            {
                pageNote: {
                    number: 1,
                    page: { address: "https://shop.example/", title: "Cart" },
                    spot: { ...SPOT, name: "n".repeat(120), text: "t".repeat(200) },
                },
            },
        ];

        expect(fitsPage(quote(`+${long}`), undefined)).toBe(true);
        expect(fitsPage(quote(`+${long}`), notes)).toBe(false);
        expect(fitsPage("why?", notes)).toBe(true);
        expect(fitsPage(quote(), notes)).toBe(true);
    });

    it("has room for a few quotes, not for any number", () => {
        expect(fitsPullRequestPage(`${quote()}\n\n${quote()}`)).toBe(true);

        const long = "a".repeat(MAX_PAGE_CHARS);

        expect(fitsPullRequestPage(quote(`+${long}`))).toBe(false);
        expect(fitsPullRequestPage(`${long}a`)).toBe(true);
    });
});
