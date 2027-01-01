import { describe, expect, it } from "vitest";

import { purposeOfStagingKey, stagingKeyFor, stagingPrefixFor, uploadStatePrefixFor } from "./chat-upload-staging";

const UPLOAD = "V1StGXR8_Z5jdHi6B-myT";

describe("staging keys", () => {
    it("spells a user id as one path segment, and refuses one that is not", () => {
        expect(stagingPrefixFor("user_1")).toBe("uploads/user_1/");
        expect(uploadStatePrefixFor("user_1")).toBe("upload-state/user_1/");

        for (const userId of ["", "a/b", "/", "uploads/x"]) {
            expect(() => stagingPrefixFor(userId)).toThrow("path segment");
            expect(() => uploadStatePrefixFor(userId)).toThrow("path segment");
            expect(() => stagingKeyFor(userId, UPLOAD)).toThrow("path segment");
        }
    });

    it("reads the purpose back from the key it was minted for", () => {
        expect(purposeOfStagingKey(stagingKeyFor("user_1", UPLOAD))).toBe("chat");
        expect(purposeOfStagingKey(stagingKeyFor("user_1", UPLOAD, "reference-media"))).toBe("reference-media");
        expect(purposeOfStagingKey(stagingKeyFor("user_1", UPLOAD, "knowledge"))).toBe("knowledge");
    });

    it("writes a knowledge upload outside every staging prefix, and reads no batch import as one", () => {
        expect(stagingKeyFor("user_1", UPLOAD, "knowledge")).toBe(`knowledge/user_1/${UPLOAD}`);
        expect(() => stagingKeyFor("a/b", UPLOAD, "knowledge")).toThrow("path segment");
        expect(() => stagingKeyFor("", UPLOAD, "knowledge")).toThrow("path segment");
        expect(purposeOfStagingKey("knowledge/user_1/0a1b2c3d-0a1b-4c3d-8e9f-0a1b2c3d4e5f")).toBe("chat");
        expect(purposeOfStagingKey(`knowledge/user_1/nested/${UPLOAD}`)).toBe("chat");
    });
});
