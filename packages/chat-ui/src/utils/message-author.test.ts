import { describe, expect, it } from "vitest";

import type { PromptMessage } from "./message-author";
import { isOwnersPrompt, isOwnPrompt, isViewersOwnMessage, otherPersonOf } from "./message-author";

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

describe(isOwnPrompt, () => {
    const ana = { ownerId: undefined, viewerId: "ana" };
    const text = (neore?: {
        appWritten?: true;
        guestText?: string;
        notTyped?: { draft?: string; impersonated?: true };
        origin?: { id: string; kind: string; name: string };
        outsideAgent?: true;
    }) => {
        return { text: "hello", type: "text", ...(neore && { providerMetadata: { neore } }) };
    };
    const prompt = (message: Partial<PromptMessage> = {}): PromptMessage => {
        return { parts: [text()], role: "user", status: "success", userId: "ana", ...message };
    };

    it.each<[string, Partial<PromptMessage>]>([
        ["typed", {}],
        ["a file with no words", { parts: [{ type: "file", url: "https://a.test/b.png" }] }],
        ["a suggestion they sent", { parts: [text({ notTyped: { draft: "suggestion" } })] }],
        ["a computer's that names nobody as its typist", { parts: [text({ notTyped: { draft: "computer" } })] }],
        ["their own words beside a guest's note", { parts: [text(), text({ guestText: "note-1" })] }],
    ])("is the viewer's: %s", (_name, message) => {
        expect(isOwnPrompt(prompt(message), ana)).toBe(true);
    });

    it.each<[string, Partial<PromptMessage>]>([
        ["a reply", { role: "assistant" }],
        ["a collaborator's", { userId: "bo" }],
        ["one whose author deleted their account", { userId: "deleted-user" }],
        ["one that names nobody", { userId: undefined }],
        ["a goal's instruction", { agentName: "neore:goal" }],
        ["a schedule's or a trigger's", { parts: [text({ appWritten: true })] }],
        ["an API key's in the cloud", { parts: [text({ outsideAgent: true })] }],
        ["an API key's on a computer", { parts: [text({ origin: { id: "k1", kind: "api_key", name: "CI" } })] }],
        ["an unattended run's", { parts: [text({ origin: { id: "r1", kind: "unattended", name: "Nightly" } })] }],
        ["a guest's note", { parts: [text({ guestText: "note-1" })] }],
        ["an admin's, written as the person", { parts: [text({ notTyped: { impersonated: true } })] }],
    ])("is not the viewer's: %s", (_name, message) => {
        expect(isOwnPrompt(prompt(message), ana)).toBe(false);
    });

    it("is nobody's while the viewer is not known", () => {
        expect(isOwnPrompt(prompt(), { ownerId: undefined, viewerId: undefined })).toBe(false);
    });
});
