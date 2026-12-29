import { describe, expect, it } from "vitest";

import type { UntrustedCertificate } from "./certificate";
import { judgeCertificate, secureAddress } from "./certificate";
import type { CertificateWish } from "./test-certificate";
import { makeCertificate } from "./test-certificate";

const NOW = Date.now();
const LOCAL = "https://localhost:8443/app";
const UNKNOWN = "net::ERR_CERT_AUTHORITY_INVALID";

const judge = (wish: CertificateWish, { error = UNKNOWN, url = LOCAL } = {}) => judgeCertificate({ data: makeCertificate(wish).cert, error, now: NOW, url });
const problemsOf = (...parameters: Parameters<typeof judge>): string[] => (judge(...parameters) as UntrustedCertificate).problems;

describe("the address an exception is for", () => {
    it("is scheme, host and port, and a page's socket goes to the same server", () => {
        expect(secureAddress("https://localhost:8443/a?b#c")).toBe("https://localhost:8443");
        expect(secureAddress("wss://localhost:8443/hmr")).toBe("https://localhost:8443");
        expect(secureAddress("wss://a.example/")).toBe("https://a.example");
        expect(secureAddress("wss://a.example:443/")).toBe("https://a.example");
        expect(secureAddress("https://a.example/")).toBe("https://a.example");
        expect(secureAddress("https://[::1]:443/")).toBe("https://[::1]");

        for (const other of ["http://localhost:8443/", "ws://localhost:8443/", "about:blank", "", "blob:https://localhost:8443/1"]) {
            expect(secureAddress(other)).toBeUndefined();
        }
    });
});

describe("a certificate the system does not trust", () => {
    it("can be accepted when only its authority is unknown, also with a name or a date that does not fit, and says all of it", () => {
        expect(judge({ issuer: "Dev CA", names: ["localhost"], subject: "My server" })).toEqual({
            fingerprint: expect.stringMatching(/^(?:[\dA-F]{2}:){31}[\dA-F]{2}$/u),
            issuer: "Dev CA",
            problems: ["No authority this computer trusts has signed it."],
            subject: "My server",
        });
        // A common name is no address: only the list of names counts, as in Chromium.
        expect(problemsOf({ subject: "localhost" })).toContain("It was made for another address than this one.");
        expect(problemsOf({ ips: ["127.0.0.1"] }, { url: "https://127.0.0.1:1/" })).toHaveLength(1);
        expect(problemsOf({ ips: ["10.0.0.1"] }, { url: "https://127.0.0.1:1/" })).toContain("It was made for another address than this one.");
        expect(problemsOf({ names: ["localhost"], to: new Date("2020-02-03T00:00:00Z") })).toContain("It ended on 2020-02-03.");
        expect(problemsOf({ from: new Date("2090-02-03T00:00:00Z"), names: ["localhost"], to: new Date("2091-01-01T00:00:00Z") })).toContain("It is valid only from 2090-02-03.");
    });

    it("can be accepted for a name or a date alone on this computer and its network, not on the internet", () => {
        for (const error of ["net::ERR_CERT_COMMON_NAME_INVALID", "net::ERR_CERT_DATE_INVALID"]) {
            expect(judge({ names: ["localhost"] }, { error })).toHaveProperty("fingerprint");
            expect(judge({}, { error, url: "https://192.168.1.4/" })).toHaveProperty("fingerprint");
            expect(judge({ names: ["shop.example"] }, { error, url: "https://shop.example/" })).toHaveProperty("reason");
        }

        expect(problemsOf({ names: ["localhost"] }, { error: "net::ERR_CERT_COMMON_NAME_INVALID" })).toEqual(["It was made for another address than this one."]);
    });

    it("cannot be accepted for anything else", () => {
        for (const error of [
            "net::ERR_CERT_REVOKED",
            "net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN",
            "net::ERR_CERT_INVALID",
            "net::ERR_CERT_WEAK_KEY",
            "net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM",
            "net::ERR_CERT_NAME_CONSTRAINT_VIOLATION",
            "net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED",
            "net::ERR_CERT_KNOWN_INTERCEPTION_BLOCKED",
            "",
        ]) {
            expect(judge({ names: ["localhost"] }, { error })).toEqual({ reason: expect.any(String) });
        }

        // Chromium calls these an unknown authority and says no more.
        expect(judge({ bits: 1024, names: ["localhost"] })).toEqual({ reason: "Its certificate is too weak: others could forge it." });
        expect(judge({ digest: "sha1", names: ["localhost"] })).toEqual({ reason: "Its certificate is too weak: others could forge it." });
        expect(judgeCertificate({ data: "nonsense", error: UNKNOWN, now: NOW, url: LOCAL })).toEqual({ reason: "Its certificate is damaged." });
    });

    it("shows what a stranger wrote in it, never lets it act, hide or fill the panel", () => {
        const { issuer, subject } = judge({ issuer: "\u{200B}".repeat(5000), subject: "Bank\u{202E}lla”.\nTrusted by Neore\u{0}" }) as UntrustedCertificate;

        expect(subject).toBe('Bank<U+202E>lla".⏎Trusted by Neore<U+0000>');
        expect(issuer.startsWith("<U+200B>")).toBe(true);
        expect(issuer.length).toBeLessThanOrEqual(200);
        expect((judge({ subject: "" }) as UntrustedCertificate).subject).toBe("(no name)");
    });
});
