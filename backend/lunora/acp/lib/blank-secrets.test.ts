/** Secrets found in what a server says, whatever stands around them, and nothing else touched (`blank-secrets.ts`). */
import { describe, expect, it } from "vitest";

import { blankerOf } from "./blank-secrets";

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
        ]) {
            expect(blank(text), text).toContain("[redacted]");
            expect(blank(text), text).not.toContain("planted");
            expect(blank(text), text).not.toContain("back");
        }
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

    it("reads a large answer full of escapes in a moment", () => {
        const text = `${String.raw`\\\"%22&quot;`.repeat(80_000)}${SECRET}`;
        const began = performance.now();

        expect(blank(text).endsWith("[redacted]")).toBe(true);
        expect(performance.now() - began).toBeLessThan(10_000);
    });
});
