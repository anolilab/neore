import { describe, expect, it } from "vitest";

import { isOwnersPrompt, isViewersOwnMessage, otherPersonOf } from "./message-author";

describe(isViewersOwnMessage, () => {
    it("is the viewer's when the row names the viewer", () => {
        expect(isViewersOwnMessage({ userId: "ana" }, "ana")).toBe(true);
        expect(isViewersOwnMessage({ userId: "ana" }, "bo")).toBe(false);
    });

    it("proves nothing for a saved row naming nobody, or while the viewer is unknown", () => {
        expect(isViewersOwnMessage({}, "ana")).toBe(false);
        expect(isViewersOwnMessage({ userId: "ana" }, undefined)).toBe(false);
    });

    it("is the viewer's for the composer's own unsaved send", () => {
        expect(isViewersOwnMessage({ status: "pending" }, "ana")).toBe(true);
    });
});

describe(isOwnersPrompt, () => {
    it("is the owner's prompt when a row naming nobody is read by the owner", () => {
        expect(isOwnersPrompt({}, { ownerId: "ana", viewerId: "ana" })).toBe(true);
    });

    it("proves nothing for a teammate or an organization reader, or while either person is unknown", () => {
        expect(isOwnersPrompt({}, { ownerId: "ana", viewerId: "bo" })).toBe(false);
        expect(isOwnersPrompt({}, { ownerId: undefined, viewerId: undefined })).toBe(false);
        expect(isOwnersPrompt({}, { ownerId: "ana", viewerId: undefined })).toBe(false);
    });

    it("leaves a row that names someone to isViewersOwnMessage", () => {
        expect(isOwnersPrompt({ userId: "ana" }, { ownerId: "ana", viewerId: "ana" })).toBe(false);
    });
});

describe(otherPersonOf, () => {
    it("returns a person who is neither the owner nor the viewer", () => {
        expect(otherPersonOf("cy", { ownerId: "ana", viewerId: "bo" })).toBe("cy");
    });

    it("returns nothing for the owner, the viewer, or a row naming nobody", () => {
        expect(otherPersonOf("ana", { ownerId: "ana", viewerId: "bo" })).toBeUndefined();
        expect(otherPersonOf("bo", { ownerId: "ana", viewerId: "bo" })).toBeUndefined();
        expect(otherPersonOf(undefined, { ownerId: "ana", viewerId: "bo" })).toBeUndefined();
    });

    it("claims nothing while the owner or the viewer is not known", () => {
        expect(otherPersonOf("cy", { ownerId: undefined, viewerId: "bo" })).toBeUndefined();
        expect(otherPersonOf("cy", { ownerId: "ana", viewerId: undefined })).toBeUndefined();
    });
});
