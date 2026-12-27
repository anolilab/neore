import { afterEach, describe, expect, it, vi } from "vitest";

import { readHtmlPage } from "./html-page";

/** How many characters reading `html` looks at, searches included: the same on every machine, unlike a time. */
const charactersRead = (html: string): number => {
    const { exec } = RegExp.prototype;
    const { indexOf } = String.prototype;
    const charAt = vi.spyOn(String.prototype, "charAt");
    const codePointAt = vi.spyOn(String.prototype, "codePointAt");
    let searched = 0;

    vi.spyOn(String.prototype, "indexOf").mockImplementation(function indexOfCounted(this: string, search, from = 0) {
        const index = Reflect.apply(indexOf, this, [search, from]) as number;

        searched += (index === -1 ? this.length : index) - from + 1;

        return index;
    });
    vi.spyOn(RegExp.prototype, "exec").mockImplementation(function execCounted(this: RegExp, text) {
        const from = this.lastIndex;
        const match = Reflect.apply(exec, this, [text]) as RegExpExecArray | null;

        searched += (match?.index ?? text.length) - from + 1;

        return match;
    });

    readHtmlPage(html, ["nav", "footer", "header"]);

    return searched + charAt.mock.calls.length + codePointAt.mock.calls.length;
};

describe(readHtmlPage, () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the title, the description and the text of the body, without scripts, styles and comments", () => {
        const page = readHtmlPage(`<!DOCTYPE html><HTML><head><TITLE> News </TITLE><meta name="description" content="Plain">
            <meta content="It's &quot;open&quot;" property="og:description"><style>p > a { color: red }</style></head>
            <body class="a>b"><!-- <p>old</p> --><h1>Rates</h1><script>if (a < b) document.write("</p>")</script >
            <p title="1 > 0">When 1 < 2,<br/>buy.</p><noscript>Turn it on</noscript></body></HTML>`);

        expect(page).toStrictEqual({ description: "It's &quot;open&quot;", text: "Rates When 1 < 2, buy. Turn it on", title: "News" });
    });

    it.each([
        ["a style", "<style>.hero { color: red"],
        ["a script", '<script type="application/json">{"props": "<p>data</p>"'],
        ["a script's end tag", "<script>let a = 1;</scr"],
        ["a comment", "<!-- a note"],
        ["a tag", '<a href="https://example.com/a'],
        ["a tag's first character", "<"],
    ])("drops %s the page was cut in, and keeps the text before it", (_case, cut) => {
        expect(readHtmlPage(`<title>News</title><body><p>The start.</p>${cut}`)).toStrictEqual({ text: "The start.", title: "News" });
    });

    it.each([
        ["a double quote", '<a href="x>link</a>'],
        ["a single quote", "<img alt='Bob>"],
        ["a quote in the last tag before the title", '<p class="a>'],
    ])("goes on past %s that is never closed", (_case, tag) => {
        const page = readHtmlPage(`<body><p>Intro</p>${tag}<p>Rest of the page</p><title>After</title>`);

        expect(page.text).toContain("Intro");
        expect(page.text).toContain("Rest of the page");
        expect(page.title).toBe("After");
    });

    it("ends a tag at its first `>` once a quote has no end, and reads the elements after it", () => {
        const page = readHtmlPage("<body><a href=\"x>one</a><a href='y>two</a><script>var a = 1</script><p>three</p>");

        expect(page.text).toBe("one two three");
    });

    it("decodes the entities of the title, closes an element on an end tag with attributes, and reads a title once", () => {
        const page = readHtmlPage("<title>Fish &amp; &#67;hips\n  &lt;1&gt;</title><title>Second</title><body><script>a</script x>b<p>c</p>");

        expect(page).toStrictEqual({ text: "b c", title: "Fish & Chips <1>" });
    });

    it("leaves out the elements named, and loses only the tag of one that is never closed", () => {
        expect(readHtmlPage("<nav>Menu</nav><p>One</p><footer>Imprint</footer>", ["nav", "footer"]).text).toBe("One");
        expect(readHtmlPage("<nav><p>One</p>", ["nav"]).text).toBe("One");
    });

    it.each([
        "<script>",
        "<script",
        "<style>",
        "<title",
        "<title>",
        "<!--",
        "<nav>",
        "<meta ",
        "<",
        "</",
        '<a b="',
        "<a b='\">",
        "<nav></nav>",
        "<script></script>",
    ])("looks at each character of a page of nothing but %s a few times at most", (part) => {
        const html = part.repeat(Math.ceil((32 * 1024) / part.length));

        expect(charactersRead(html)).toBeLessThan(12 * html.length);
    });

    it.each(["<script>", "<script", "<title", "<!--"])("reads 1 MiB of %s", (part) => {
        expect(readHtmlPage(part.repeat((1024 * 1024) / part.length)).text).toBe("");
    });
});
