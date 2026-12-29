import { afterEach, describe, expect, it, vi } from "vitest";

import { readHtmlPage } from "./html-page";

/** How many characters reading `html` looks at, searches included: the same on every machine, unlike a time. */
const charactersRead = (html: string, isXml: boolean): number => {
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

    readHtmlPage(html, { isXml, without: ["nav", "footer", "header"] });

    return searched + charAt.mock.calls.length + codePointAt.mock.calls.length;
};

describe(readHtmlPage, () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the title, the meta tags, the links and the text of the body, without scripts, styles and comments", () => {
        const page = readHtmlPage(`<!DOCTYPE html><HTML><head><TITLE> News </TITLE><meta name="description" content="Plain">
            <meta content="It's &quot;open&quot;" property="og:description">
            <meta name="author" content=" "><link rel="icon" href="/a.png"><style>p > a { color: red }</style></head>
            <body class="a>b"><!-- <p>old</p> --><h1>Rates</h1><script>if (a < b) document.write("</p>")</script >
            <p title="1 > 0">When 1 < 2,<br/>buy.</p><noscript>Turn it on</noscript></body></HTML>`);

        expect(page).toStrictEqual({
            links: [
                new Map([
                    ["href", "/a.png"],
                    ["rel", "icon"],
                ]),
            ],
            meta: new Map([
                ["description", "Plain"],
                ["og:description", "It's &quot;open&quot;"],
            ]),
            text: "Rates When 1 < 2, buy. Turn it on",
            title: "News",
        });
    });

    it.each([
        ["a style", "<style>.hero { color: red"],
        ["a script", '<script type="application/json">{"props": "<p>data</p>"'],
        ["a script's end tag", "<script>let a = 1;</scr"],
        ["a comment", "<!-- a note"],
        ["a tag", '<a href="https://example.com/a'],
        ["a tag's first character", "<"],
    ])("drops %s the page was cut in, and keeps the text before it", (_case, cut) => {
        expect(readHtmlPage(`<title>News</title><body><p>The start.</p>${cut}`)).toMatchObject({ text: "The start.", title: "News" });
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

        expect(page).toMatchObject({ text: "b c", title: "Fish & Chips <1>" });
    });

    it("leaves out the elements named, and loses only the tag of one that is never closed", () => {
        expect(readHtmlPage("<nav>Menu</nav><p>One</p><footer>Imprint</footer>", { without: ["nav", "footer"] }).text).toBe("One");
        expect(readHtmlPage("<nav><p>One</p>", { without: ["nav"] }).text).toBe("One");
    });

    it.each([
        ["a script named in the title", "<title>The <script> tag</title><body><p>One</p>", "The <script> tag"],
        ["a comment mark in the title", "<title>What <!-- means</title><body><p>One</p>", "What <!-- means"],
        ["a body named in the title", "<title>The <body> element</title><body><p>One</p>", "The <body> element"],
    ])("goes on after %s", (_case, html, title) => {
        expect(readHtmlPage(html)).toMatchObject({ text: "One", title });
    });

    it.each([
        ["a tag shown in a text field", "<textarea><script></textarea><p>One</p>", "<script> One"],
        ["a tag shown in an example", "<xmp><style></xmp><p>One</p>", "<style> One"],
        ["what a frame holds for old browsers", "<iframe>Not supported <script></iframe><p>One</p>", "One"],
        ["an empty style in a drawing", "<svg><defs><style/></defs></svg><p>One</p>", "One"],
        ["an empty script in a drawing", '<svg><script href="a.js"/></svg><p>One</p><script>two()</script>', "One"],
        ["an empty drawing", "<svg/><p>One</p><script src=a.js />two()</script>", "One"],
        ["CDATA in a drawing", "<svg><text><![CDATA[1 < 2 > 0]]></text></svg><p>One</p>", "1 < 2 > 0 One"],
        ["a quote inside an unquoted value", '<a href=/s?q="a>One</a>', "One"],
        ["a comment ended with --!>", "<!-- a --!><p>One</p>", "One"],
        ["a whole comment of four characters and one more", "<!--><p>One</p>", "One"],
    ])("reads the page past %s", (_case, html, text) => {
        expect(readHtmlPage(html).text).toBe(text);
    });

    it("takes a script as open in HTML, also when its tag ends in a slash, as a browser does", () => {
        expect(readHtmlPage("<p>One</p><script src=a.js />two()</script><p>Three</p>").text).toBe("One Three");
    });

    it("reads XHTML, whose empty tags end in a slash", () => {
        const page = readHtmlPage(
            '<html><head><title>News</title><script src="a.js"/><meta name="description" content="Plain"/></head><body><p>One</p></body></html>',
            {
                isXml: true,
            },
        );

        expect(page).toMatchObject({ meta: new Map([["description", "Plain"]]), text: "One", title: "News" });
    });

    it("reads the HTML a feed keeps in CDATA sections", () => {
        const page = readHtmlPage(
            "<rss><title><![CDATA[News]]></title><description><![CDATA[Rates fell, <b>said</b> the bank.<script>a()</script>]]></description><p>1 <![CDATA[< 2",
            { isXml: true },
        );

        expect(page).toMatchObject({ text: "News Rates fell, said the bank. 1 < 2", title: "News" });
    });

    describe.each([false, true])("as XML: %s", (isXml) => {
        it.each([
            "<script>",
            "<script",
            "<style>",
            "<title",
            "<title>",
            "<title></title>",
            "<textarea>",
            "<iframe>",
            "<iframe></iframe>",
            "<!--",
            "<!---",
            "<!-- --!>",
            "-",
            "<nav>",
            "<meta ",
            "<",
            "</",
            '<a b="',
            "<a b='\">",
            '<a b=c"',
            "<a b=",
            "=",
            "<svg>",
            "<svg><style/>",
            "<svg><title>",
            "</svg>",
            "<![CDATA[",
            "<svg><![CDATA[",
            "<![CDATA[<svg>",
            "<![CDATA[]]>",
            "]]>",
            "<nav></nav>",
            "<script></script>",
        ])("looks at each character of a page of nothing but %s a few times at most", (part) => {
            const html = part.repeat(Math.ceil((32 * 1024) / part.length));

            expect(charactersRead(html, isXml)).toBeLessThan(12 * html.length);
        });
    });
});
