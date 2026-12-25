import { describe, expect, it } from "vitest";

import { isPreHostRefusal, isValidationRefusal, methodToUse } from "./pull-request-writes";

describe("methodToUse", () => {
    it("keeps a choice the repository allows", () => {
        expect(methodToUse(["merge", "squash"], "squash")).toBe("squash");
    });

    it("falls back to the first allowed method when the choice is gone or was never made", () => {
        expect(methodToUse(["merge", "squash"], "rebase")).toBe("merge");
        expect(methodToUse(["squash", "rebase"], null)).toBe("squash");
    });

    it("offers nothing when the repository allows no method", () => {
        expect(methodToUse([], "merge")).toBeNull();
    });
});

describe("isPreHostRefusal", () => {
    it.each(["BAD_REQUEST", "FORBIDDEN", "TOO_MANY_REQUESTS", "UNAUTHORIZED", "VALIDATION_ERROR"])("treats %s as thrown before any host call", (code) => {
        expect(isPreHostRefusal({ code })).toBe(true);
    });

    it("reads the code under data, where the client puts a server error's code", () => {
        expect(isPreHostRefusal({ data: { code: "TOO_MANY_REQUESTS" } })).toBe(true);
        expect(isPreHostRefusal({ data: { code: "INTERNAL_SERVER_ERROR" } })).toBe(false);
    });

    it("does not treat a server failure as a refusal: the host may have acted before it failed", () => {
        expect(isPreHostRefusal({ code: "INTERNAL_SERVER_ERROR" })).toBe(false);
    });

    it("does not treat an error without a code as a refusal", () => {
        expect(isPreHostRefusal(new Error("connection lost"))).toBe(false);
        expect(isPreHostRefusal(undefined)).toBe(false);
    });
});

describe("isValidationRefusal", () => {
    it.each(["BAD_REQUEST", "VALIDATION_ERROR"])("treats %s, at the top or under data, as the server's input check", (code) => {
        expect(isValidationRefusal({ code })).toBe(true);
        expect(isValidationRefusal({ data: { code } })).toBe(true);
    });

    it.each(["FORBIDDEN", "TOO_MANY_REQUESTS", "INTERNAL_SERVER_ERROR"])("does not treat %s as an input check", (code) => {
        expect(isValidationRefusal({ code })).toBe(false);
    });
});
