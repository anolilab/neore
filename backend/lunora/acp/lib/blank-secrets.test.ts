/** Secrets found in what a server says, whatever stands around them, and nothing else touched (`blank-secrets.ts`). */
import { describe, expect, it } from "vitest";

import { blankerOf, TooManyEscapesError } from "./blank-secrets";

const SOME_OF_IT = /planted|back/u;
const SECRET = ["planted", "%41%", String.raw`"\back`, "end"].join("-");
const { blank, isSecretNumber } = blankerOf([SECRET, "k3y+/w1th==", "00123456789"]);

describe("blanking secrets in a server's words", () => {
    it("keeps everything around a secret as it was, escapes included", () => {
        expect(blank(String.raw`{"a":"\u00e9\n","b":${JSON.stringify(SECRET)},"c":"50%25 &amp; \"x\""}`)).toBe(
            String.raw`{"a":"\u00e9\n","b":"[redacted]","c":"50%25 &amp; \"x\""}`,
        );
    });

    it("finds one that looks escaped itself, in any mix of escapes", () => {
        for (const text of [
            SECRET,
            encodeURIComponent(SECRET),
            JSON.stringify(encodeURIComponent(SECRET)),
            encodeURIComponent(JSON.stringify(SECRET)),
            JSON.stringify(JSON.stringify(JSON.stringify(SECRET))),
            SECRET.replaceAll('"', "&#34;").replaceAll("-", "&#x2d;"),
            `data:text/plain;base64,${btoa(JSON.stringify({ sent: SECRET }))}`,
        ]) {
            expect(blank(text), text).toContain("[redacted]");
            expect(blank(`${text} ${"word ".repeat(2000)}`), text).not.toMatch(SOME_OF_IT);
        }
    });

    it("finds one in a form, with its spaces and letters beyond ASCII", () => {
        const phrase = ["Zb+X9%>b", "Xß phrase"].join(" ");

        expect(blankerOf([phrase]).blank(new URLSearchParams({ sent: phrase, to: "x" }).toString())).toBe("sent=[redacted]&to=x");
    });

    it("finds one with no plain letter or digit in it", () => {
        expect(blankerOf(["пароль-да"]).blank(String.raw`is \u043f\u0430\u0440\u043e\u043b\u044c-\u0434\u0430.`)).toBe("is [redacted].");
    });

    it("finds one that overlaps another once, and each of many", () => {
        expect(blankerOf(["abcd-efgh", "efgh-ijkl"]).blank("<abcd-efgh-ijkl> abcd-efgh")).toBe("<[redacted]> [redacted]");
    });

    it("finds one beside letters that get longer in small letters", () => {
        expect(blank(`İİİ ${SECRET.toUpperCase()} Σ`)).toBe("İİİ [redacted] Σ");
        expect(blankerOf(["ΠΑΡΟΛΑΣ1"]).blank("is παρολασ1, ΠΑΡΟΛΑΣ1")).toBe("is [redacted], [redacted]");
    });

    it("finds a token without its padding, and a number without its zeros", () => {
        expect(blank("k3y+/w1th")).toBe("[redacted]");
        expect(blank("account 123456789.")).toBe("account [redacted].");
        expect([123_456_789, -123_456_789, 12].map((value) => isSecretNumber(value))).toEqual([true, true, false]);
    });

    it("leaves words, identifiers and files alone", () => {
        const file = btoa("nothing of it in here at all");

        for (const text of [
            "",
            "pull_requests",
            "0b7cbd1f-3f0e-4a3a-9c7e-0e1f6f3a1c55",
            file,
            `${file.slice(0, 20)}\n${file.slice(20)}`,
            "&nope; %zz \\",
            String.raw`\u12`,
        ]) {
            expect(blank(text)).toBe(text);
        }
    });

    it("reads a large answer full of escapes of every kind, and finds the one secret in it", () => {
        const nested = `${String.raw`\\\\\"`}%25252541&amp;amp;amp;quot;İ PLAIN WORDS `.repeat(90_000);
        const began = performance.now();

        expect(nested.length).toBeGreaterThan(3_500_000);
        expect(blank(`${nested}${JSON.stringify(SECRET)}`).endsWith(' "[redacted]"')).toBe(true);
        expect(performance.now() - began).toBeLessThan(8000);
    });

    it("gives up on an answer that takes too much to read, and passes none of it on", () => {
        const text = `planted ${String.raw`\\\\\"`}%252541&amp;amp;quot;`.repeat(110_000);

        expect(() => blank(text)).toThrow(TooManyEscapesError);
    });
});
