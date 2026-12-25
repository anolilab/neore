/** The document of a sign-in call's answer is read the way the core wrote it (`packages/device-core/src/acp_auth.rs`): any other shape is no answer. */
import { describe, expect, it } from "vitest";

import { isSignInLink, parseAuthDocument, refusalWord } from "./auth-document";

const doc = (fields: Record<string, unknown>): string =>
    JSON.stringify({ attemptId: "a1", kind: "attempt", methodName: "Device code", revision: 1, state: "waiting", ...fields });
const status = (fields: Record<string, unknown> = {}): string =>
    JSON.stringify({ canSignOut: false, kind: "status", methods: [], state: "signed_out", ...fields });

describe("an attempt's document", () => {
    it("reads the link and the words of a waiting attempt, and nothing else", () => {
        expect(parseAuthDocument(doc({ link: "https://auth.example.com/d", message: "Enter ABCD" }))).toStrictEqual({
            attemptId: "a1",
            kind: "attempt",
            link: "https://auth.example.com/d",
            message: "Enter ABCD",
            methodName: "Device code",
            revision: 1,
            state: "waiting",
        });
        expect(parseAuthDocument(doc({ token: "sk-secret" }))).toBeUndefined();
    });

    it("refuses a link that is not a plain https address, and a link or words on an attempt that is not waiting", () => {
        // Written so a formatter does not turn the insecure address into a secure one.
        const plain = ["http", "://auth.example.com/"].join("");
        const script = ["java", "script:alert(1)"].join("");

        for (const link of [
            plain,
            "https://u:p@auth.example.com/",
            "https://auth.example.com:444/",
            "https://localhost/",
            "https://auth.example.com/a b",
            script,
        ]) {
            expect(parseAuthDocument(doc({ link })), link).toBeUndefined();
        }

        expect(parseAuthDocument(doc({ link: "https://auth.example.com/d", state: "failed" }))).toBeUndefined();
        expect(parseAuthDocument(doc({ message: "words alone" }))).toBeUndefined();
        expect(parseAuthDocument(doc({ link: "https://auth.example.com/d", message: "x".repeat(301) }))).toBeUndefined();
        expect(isSignInLink("https://auth.example.com/d")).toBe(true);
    });

    it("takes a reason only from the fixed words and only on an end", () => {
        expect(parseAuthDocument(doc({ reason: "timed_out", state: "failed" }))).toMatchObject({ reason: "timed_out" });
        expect(parseAuthDocument(doc({ reason: "the agent said sk-secret", state: "failed" }))).toBeUndefined();
        expect(parseAuthDocument(doc({ reason: "timed_out" }))).toBeUndefined();
        expect(parseAuthDocument(doc({ state: "bogus" }))).toBeUndefined();
        expect(parseAuthDocument(doc({ revision: -1 }))).toBeUndefined();
        expect(parseAuthDocument(doc({ attemptId: "has space" }))).toBeUndefined();
    });
});

describe("a status document", () => {
    it("lists at most eight distinct methods with the closed fields", () => {
        const method = (id: string) => {
            return { id, kind: "agent", name: "Method", remote: false };
        };

        expect(parseAuthDocument(status({ methods: [method("a"), { ...method("b"), kind: "terminal" }] }))).toMatchObject({
            kind: "status",
            state: "signed_out",
        });
        expect(parseAuthDocument(status({ methods: [method("a"), method("a")] }))).toBeUndefined();
        expect(parseAuthDocument(status({ methods: Array.from({ length: 9 }, (_, index) => method(`m${String(index)}`)) }))).toBeUndefined();
        expect(parseAuthDocument(status({ methods: [{ ...method("a"), command: "sh" }] }))).toBeUndefined();
        expect(parseAuthDocument(status({ detail: "agent text" }))).toBeUndefined();
    });
});

describe("what is not a document", () => {
    it("reads as nothing: text, an array, a bare word, a huge body", () => {
        for (const text of ["accepted", "[]", "null", "{", "", doc({}).padEnd(9000, " ")]) {
            expect(parseAuthDocument(text), text.slice(0, 20)).toBeUndefined();
        }

        expect(parseAuthDocument(undefined)).toBeUndefined();
    });

    it("turns a refusal into one of our own words, whatever the text said", () => {
        expect(refusalWord("refused: sign_in_off")).toBe("switched_off");
        expect(refusalWord("The device refused the request: agent_not_approved")).toBe("not_approved");
        expect(refusalWord("refused: the agent said sk-secret")).toBe("unreachable");
        expect(refusalWord("refused: constructor")).toBe("unreachable");
        expect(refusalWord(undefined)).toBe("unreachable");
    });
});
