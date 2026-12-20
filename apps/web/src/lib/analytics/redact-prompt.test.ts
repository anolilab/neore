import type { CaptureResult } from "posthog-js";
import { describe, expect, it } from "vitest";

import { redactPromptFromEvent } from "./redact-prompt";

/** Words of the nested test's prompt, none of which may reach the event. */
const PROMPT_WORDS = /secret|more|end/u;

const pageView = (properties: CaptureResult["properties"]): CaptureResult => ({ event: "$pageview", properties, uuid: "event" }) as CaptureResult;

describe(redactPromptFromEvent, () => {
    it("removes a prompt link's text from the page URL and keeps the rest of the address", () => {
        const event = redactPromptFromEvent(pageView({ $current_url: "https://app.test/chat?prompt=my+secret+%26+more&model=gpt#top" }));

        expect(event?.properties.$current_url).toBe("https://app.test/chat?prompt=redacted&model=gpt");
    });

    it("drops the fragment of every address, where a guest link carries its token", () => {
        const page = `https://app.test/guest#${"ab".repeat(32)}`;
        const event = redactPromptFromEvent(
            pageView({
                $current_url: page,
                $referrer: page,
                $set: { $current_url: page },
                $set_once: { $initial_current_url: page, $initial_referrer: page },
                url: page,
            }),
        );

        expect(JSON.stringify(event)).not.toContain("abab");
        expect(event?.properties.$current_url).toBe("https://app.test/guest");
    });

    it("removes a snapshot token that no plain `redirectTo` destination holds, which only the general token pass reaches", () => {
        const token = "ab12".repeat(16);
        const nestedReturn = `https://app.test/auth/sign-in?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fsnapshot%252F${token}&x=1`;
        const event = redactPromptFromEvent(
            pageView({
                $current_url: `https://app.test/snapshot/${token}`,
                $elements_chain: `a:href="/snapshot/${token}"nth-child="1"`,
                $referrer: nestedReturn,
            }),
        );

        expect(JSON.stringify(event)).not.toContain(token);
        expect(event?.properties.$current_url).toBe("https://app.test/snapshot/redacted");
        expect(event?.properties.$elements_chain).toBe('a:href="/snapshot/redacted"nth-child="1"');
        expect(event?.properties.$referrer).toBe("https://app.test/auth/sign-in?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fsnapshot%252Fredacted&x=1");
    });

    it("leaves what it has redacted as it is when it redacts it again", () => {
        const token = "ab12".repeat(16);
        const once = redactPromptFromEvent(
            pageView({
                $current_url: `https://app.test/auth/sign-in?redirectTo=%2Fsnapshot%2F${token}%3Fnext%3D%2Fsnapshot%2F${token}&x=1`,
                $referrer: `https://app.test/auth/sign-in?redirectTo=%2Fsnap%09shot%2F${token}`,
            }),
        );

        expect(redactPromptFromEvent(once)).toStrictEqual(once);
        expect(once?.properties.$current_url).toBe("https://app.test/auth/sign-in?redirectTo=%2Fsnapshot%2Fredacted%3Fnext%3D%2Fsnapshot%2Fredacted&x=1");
        expect(once?.properties.$referrer).toBe("https://app.test/auth/sign-in?redirectTo=%2Fsnap%09shot%2Fredacted");
    });

    it("drops the fragment of a guest link written relative, as an autocaptured href is", () => {
        const event = redactPromptFromEvent(pageView({ $elements_chain: `a:href="/guest#${"cd".repeat(32)}"nth-child="1"` }));

        expect(JSON.stringify(event)).not.toContain("cdcd");
        expect(event?.properties.$elements_chain).toBe('a:href="/guest"nth-child="1"');
    });

    it("drops the fragment of a guest link encoded in another address, at any depth", () => {
        const once = `https://app.test/sign-in?redirectTo=%2Fguest%23${"cd".repeat(32)}&x=1`;
        const twice = `https://app.test/a?next=%252Fguest%2523${"cd".repeat(32)}`;
        const event = redactPromptFromEvent(pageView({ $current_url: once, $referrer: twice }));

        expect(JSON.stringify(event)).not.toContain("cdcd");
        expect(event?.properties.$current_url).toBe("https://app.test/sign-in?redirectTo=%2Fguest&x=1");
        // A value that only looks alike is left alone.
        expect(redactPromptFromEvent(pageView({ q: "guest%231 issue" }))?.properties.q).toBe("guest%231 issue");
    });

    it("drops the message anchor of the chat a sign-in page returns to, and keeps the siblings after it", () => {
        const anchor = "message-8d3f1c0a:2";
        const once = `https://app.test/auth/two-factor?redirectTo=%2Fchat%2Fthread-7%3Fa%3D1%23${anchor}&x=1`;
        const bare = `/auth/sign-in?redirectTo=%2Fchat%2Fthread-7%23${anchor}`;
        const twice = `https://app.test/a?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fchat%252Fthread-7%2523${anchor}`;
        const event = redactPromptFromEvent(pageView({ $current_url: once, $pathname: bare, $referrer: twice }));

        expect(JSON.stringify(event)).not.toContain("8d3f1c0a");
        expect(event?.properties.$current_url).toBe("https://app.test/auth/two-factor?redirectTo=%2Fchat%2Fthread-7%3Fa%3D1&x=1");
        expect(event?.properties.$pathname).toBe("/auth/sign-in?redirectTo=%2Fchat%2Fthread-7");
        expect(event?.properties.$referrer).toBe("https://app.test/a?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fchat%252Fthread-7");
    });

    it("ends a nested return address at the sibling parameter of its own layer", () => {
        const referrer = "https://app.test/a?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fchat%252Ft%2523message-1%3A2%26x%3D1&y=2";
        const event = redactPromptFromEvent(pageView({ $referrer: referrer }));

        expect(event?.properties.$referrer).toBe("https://app.test/a?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fchat%252Ft%26x%3D1&y=2");
    });

    it("reads a redirectTo key written with percent-encoded letters, in either case", () => {
        const plain = "/auth/sign-in?%72edirect%54o=%2Fchat%2Ft%23message-1&x=1";
        const nested = "https://app.test/a?next=%2Fauth%2Fsign-in%3F%2572edirect%2554o%3D%252Fchat%252Ft%2523message-1";
        const event = redactPromptFromEvent(pageView({ $current_url: plain, $referrer: nested }));

        expect(event?.properties.$current_url).toBe("/auth/sign-in?%72edirect%54o=%2Fchat%2Ft&x=1");
        expect(event?.properties.$referrer).toBe("https://app.test/a?next=%2Fauth%2Fsign-in%3F%2572edirect%2554o%3D%252Fchat%252Ft");
    });

    it("leaves a return address without an anchor, a hash inside its own query, and other keys alone", () => {
        const kept = [
            "/auth/sign-in?redirectTo=%2Fchat%2Fthread-7&x=%23tag",
            "/auth/sign-in?redirectTo=%2Fchat%3Ffilter%3D%2523tag&x=1",
            "/a?notredirectTo=%2Fchat%23x",
            "https://app.test/a?next=%2Fauth%2Fsign-in%3FredirectTo%3D%252Fchat%252Ft%26x%3D%2523tag",
        ];

        for (const value of kept) {
            expect(redactPromptFromEvent(pageView({ q: value }))?.properties.q).toBe(value);
        }
    });

    it("drops the fragment of a guest link with a query before it, written relative or encoded", () => {
        const token = "ef".repeat(32);
        const event = redactPromptFromEvent(
            pageView({
                $current_url: `https://app.test/sign-in?redirectTo=%2Fguest%3Futm_source%3Dx%23${token}&y=2`,
                $elements_chain: `a:href="/guest?utm_source=x#${token}"nth-child="1"`,
                $referrer: `https://app.test/a?next=%252Fguest%253Fa%253D1%2523${token}`,
            }),
        );

        expect(JSON.stringify(event)).not.toContain("efef");
        expect(event?.properties.$elements_chain).toBe('a:href="/guest?utm_source=x"nth-child="1"');
        expect(event?.properties.$current_url).toBe("https://app.test/sign-in?redirectTo=%2Fguest%3Futm_source%3Dx&y=2");
    });

    it("ends a dropped fragment at an escaped quote in an autocaptured link, keeping the rest of the chain", () => {
        const event = redactPromptFromEvent(pageView({ $elements_chain: String.raw`a:attr__href="https://app.test/guest#token\"x"nth-child="1"` }));

        expect(event?.properties.$elements_chain).toBe(String.raw`a:attr__href="https://app.test/guest\"x"nth-child="1"`);
    });

    it("removes the text of a link nested in a sign-in page's return address", () => {
        const nested = encodeURIComponent("/chat?prompt=my secret & more&model=gpt");
        const event = redactPromptFromEvent(pageView({ $set_once: { $initial_current_url: `https://app.test/auth/sign-in?redirectTo=${nested}` } }));

        expect(JSON.stringify(event)).not.toContain("secret");
        expect(JSON.stringify(event)).toContain("model%3Dgpt");
    });

    it("removes sign-up's invitation token, in the address, in a nested return address and with an encoded name", () => {
        const event = redactPromptFromEvent(
            pageView({
                $current_url: "https://app.test/auth/sign-up?invite=tok-secret-1&lang=de",
                $referrer: `https://app.test/auth/sign-in?redirectTo=${encodeURIComponent("/auth/sign-up?invite=tok-secret-2&lang=de")}`,
                url: "https://app.test/auth/sign-up?%69nvite=tok-secret-3",
            }),
        );

        expect(JSON.stringify(event)).not.toContain("tok-secret");
        expect(event?.properties.$current_url).toBe("https://app.test/auth/sign-up?invite=redacted&lang=de");
        expect(event?.properties.$referrer).toContain("lang%3Dde");
    });

    it("removes the text of a nested link whose separator is encoded but whose = is not", () => {
        const event = redactPromptFromEvent(pageView({ $current_url: "https://app.test/auth/sign-in?redirectTo=%2Fchat%3Fprompt=my+secret%26model%3Dgpt" }));

        expect(event?.properties.$current_url).toBe("https://app.test/auth/sign-in?redirectTo=%2Fchat%3Fprompt=redacted%26model%3Dgpt");
    });

    it("removes the text from heatmap data, which is filed under the page address", () => {
        const event = redactPromptFromEvent({
            event: "$$heatmap",
            properties: { $heatmap_data: { "https://app.test/chat?prompt=first": [{ x: 1 }], "https://app.test/chat?prompt=second": [{ x: 2 }] } },
            uuid: "event",
        } as CaptureResult);

        // Both pages' points are kept under the one redacted address.
        expect(event?.properties.$heatmap_data).toStrictEqual({ "https://app.test/chat?prompt=redacted": [{ x: 1 }, { x: 2 }] });
    });

    it("redacts past a quote PostHog escaped inside an autocaptured link", () => {
        // \" is how the element chain writes a quote inside an attribute value.
        const event = redactPromptFromEvent(pageView({ $elements_chain: String.raw`a:attr__href="/chat?prompt=private\"LEAK"nth-child="1"` }));

        expect(event?.properties.$elements_chain).toBe('a:attr__href="/chat?prompt=redacted"nth-child="1"');
    });

    it("redacts past a backslash before a line break", () => {
        const event = redactPromptFromEvent(pageView({ $current_url: "https://app.test/chat?prompt=abc\\\nSECRET&model=gpt" }));

        expect(event?.properties.$current_url).toBe("https://app.test/chat?prompt=redacted&model=gpt");
    });

    it("ends the redaction at the quote around an autocaptured link, keeping the rest of the element chain", () => {
        const event = redactPromptFromEvent(pageView({ $elements_chain: 'a:attr__href="/chat?prompt=hi"nth-child="1";div.card:nth-child="2"' }));

        expect(event?.properties.$elements_chain).toBe('a:attr__href="/chat?prompt=redacted"nth-child="1";div.card:nth-child="2"');
    });

    it("redacts past an apostrophe or a space, which a link written in a message can hold raw", () => {
        const event = redactPromptFromEvent(pageView({ $elements_chain: `a:attr__href="/chat?prompt=Don't share my salary"` }));

        expect(event?.properties.$elements_chain).toBe('a:attr__href="/chat?prompt=redacted"');
    });

    it("redacts a prompt parameter whose name is percent-encoded, in an address and in a nested one", () => {
        const nested = encodeURIComponent("/chat?%70rompt=private text");
        const event = redactPromptFromEvent(
            pageView({ $current_url: "https://app.test/chat?%70rompt=private%20text", $referrer: `https://app.test/auth/sign-in?redirectTo=${nested}` }),
        );

        expect(JSON.stringify(event)).not.toContain("private");
    });

    it("redacts a link nested through two sign-in redirects, keeping the parameters around it", () => {
        const inner = `/auth/sign-in?redirectTo=${encodeURIComponent("/chat?prompt=my secret%20%26 more %23 end&model=gpt")}`;
        const event = redactPromptFromEvent(pageView({ $current_url: `https://app.test/auth/sign-in?redirectTo=${encodeURIComponent(inner)}&x=1` }));

        // The prompt's own `&` and `#` are one layer deeper than the link's, so the whole text goes, not just its start.
        expect(JSON.stringify(event)).not.toMatch(PROMPT_WORDS);
        expect(event?.properties.$current_url).toContain("model%253Dgpt");
        expect(event?.properties.$current_url).toContain("&x=1");
    });

    it("redacts a link nested four layers deep", () => {
        let address = "/chat?prompt=my secret %26 more&model=gpt";

        for (let layer = 0; layer < 4; layer += 1) {
            address = `/auth/sign-in?redirectTo=${encodeURIComponent(address)}`;
        }

        const event = redactPromptFromEvent(pageView({ $current_url: `https://app.test${address}` }));

        expect(JSON.stringify(event)).not.toMatch(PROMPT_WORDS);
        expect(event?.properties.$current_url).toContain("prompt%2525253Dredacted%25252526model%2525253Dgpt");
    });

    it("drops the fragment of a deeper `redirectTo` that sits in a value with no fragment of its own", () => {
        const url = `https://app.test/a?next=%3FredirectTo%3D%2Fa%253FredirectTo%253D%2Fchat%252523message-1%2526y%253D1&z=2`;
        const event = redactPromptFromEvent(pageView({ $current_url: url }));

        expect(event?.properties.$current_url).toBe("https://app.test/a?next=%3FredirectTo%3D%2Fa%253FredirectTo%253D%2Fchat%2526y%253D1&z=2");
    });

    it("drops the fragment of each of two sibling `redirectTo` parameters, and keeps what lies between them", () => {
        const url = `https://app.test/a?next=%3FredirectTo%3D%2Fa%2523one%26k%3Dv%26redirectTo%3D%2Fb%2523two%26w%3D1`;
        const event = redactPromptFromEvent(pageView({ $current_url: url }));

        expect(event?.properties.$current_url).toBe("https://app.test/a?next=%3FredirectTo%3D%2Fa%26k%3Dv%26redirectTo%3D%2Fb%26w%3D1");
    });
});

/** The sibling parameter after a redirect, which the redaction keeps. */
const ENDS_WITH_SIBLING = /&x=1$/u;

/** The best of a few runs, after one to warm the engine up: a step that blocks the page for tens of milliseconds is what shows. */
const bestTimeOf = (run: () => void): number => {
    run();

    return Math.min(
        ...Array.from({ length: 3 }, () => {
            const start = performance.now();

            run();

            return performance.now() - start;
        }),
    );
};

/** The work grew with the square of the input before (22 ms at 16 KB, about 0.9 s at 100 KB); linear work is a few milliseconds. */
const ADVERSARIAL_BUDGET_MS = 200;
const ADVERSARIAL_SIZE = 100_000;

describe("the redaction of an adversarial address", () => {
    const repeated = (unit: string): string => unit.repeat(Math.ceil(ADVERSARIAL_SIZE / unit.length));

    it.each([
        ["a `redirectTo` that repeats inside its own value", `?redirectTo=${repeated("a?redirectTo=")}`],
        ["a `redirectTo` that repeats back to back", repeated("?redirectTo=")],
        ["an encoded `redirectTo` that repeats inside its own value", `%3FredirectTo%3D${repeated("a%3FredirectTo%3D")}`],
        ["an encoded `redirectTo` nested one layer deeper each time", `%3FredirectTo%3D${repeated("%253FredirectTo%253D")}`],
        ["encoded `redirectTo` parameters of two layers, alternating", repeated("%3FredirectTo%3D%2526redirectTo%253D")],
        ["an address that repeats its scheme", repeated("http://")],
        ["a guest link that repeats its query", repeated("/guest?")],
        ["an encoded guest link that repeats its query", repeated("/guest%3F")],
        ["an encoded guest link, itself encoded, that repeats its query", repeated("%2Fguest%253F")],
    ])("takes time linear in its length: %s", (_name, text) => {
        const elapsed = bestTimeOf(() => redactPromptFromEvent(pageView({ $current_url: `https://app.test/a?next=${text}` })));

        expect(elapsed).toBeLessThan(ADVERSARIAL_BUDGET_MS);
    });

    it("still drops the fragment of a guest link that follows a long run of guest queries", () => {
        const event = redactPromptFromEvent(
            pageView({ $current_url: `https://app.test/a?next=${repeated("%2Fguest%253F").slice(0, 5000)}%2Fguest%2523secret&x=1` }),
        );

        expect(JSON.stringify(event)).not.toContain("secret");
        expect(event?.properties.$current_url).toMatch(ENDS_WITH_SIBLING);
    });

    it("still drops a fragment that follows a long run of `redirectTo` starts", () => {
        const event = redactPromptFromEvent(
            pageView({ $current_url: `https://app.test/a?redirectTo=${repeated("a?redirectTo=").slice(0, 5000)}%23secret&x=1` }),
        );

        expect(JSON.stringify(event)).not.toContain("secret");
        expect(event?.properties.$current_url).toMatch(ENDS_WITH_SIBLING);
    });
});
