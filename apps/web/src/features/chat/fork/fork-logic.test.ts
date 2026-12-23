import { describe, expect, it } from "vitest";

import { clearsDraftAfterFork, forkGateRefusal, forkRefusalOf, isForkAttempt, isForkCommand, isForkWithText, lastCompletedReply } from "./fork-logic";

type Gate = Parameters<typeof forkGateRefusal>[0];

const REPLY = { id: "m2", index: 1 };
const READY: Gate = { hasFiles: false, isOwner: true, isStreaming: false, target: REPLY, text: "/fork", threadId: "thread-1" };

describe("the /fork command", () => {
    it.each(["/fork", "  /FORK  ", "/Fork\n"])("reads %j as the bare command", (text: string) => {
        expect(isForkCommand(text)).toBe(true);
        expect(isForkAttempt(text)).toBe(true);
        expect(isForkWithText(text)).toBe(false);
    });

    it.each(["/fork try another way", "/fork\nmore", "  /fork x"])("reads %j as the command with text after it", (text: string) => {
        expect(isForkCommand(text)).toBe(false);
        expect(isForkAttempt(text)).toBe(true);
        expect(isForkWithText(text)).toBe(true);
    });

    it.each(["\u{200B}/fork", "/fo\u{200B}rk", "/fork\u{200B}", "\u{FEFF}  /FORK \u{200D}"])(
        "reads %j, with hidden characters in it, as the bare command: they are cleaned before it is sent",
        (text: string) => {
            expect(isForkCommand(text)).toBe(true);
            expect(isForkAttempt(text)).toBe(true);
            expect(isForkWithText(text)).toBe(false);
        },
    );

    it("reads hidden characters before text as the command with text", () => {
        expect(isForkWithText("\u{200B}/fork try again")).toBe(true);
    });

    it.each(["fork", "/forked", "/forking the road", "please /fork", "/for", ""])("does not read %j as the command", (text: string) => {
        expect(isForkAttempt(text)).toBe(false);
        expect(isForkCommand(text)).toBe(false);
    });
});

describe(lastCompletedReply, () => {
    it("is the last assistant message that finished, with its place in the list", () => {
        expect(
            lastCompletedReply([
                { id: "m0", role: "user", status: "success" },
                { id: "m1", role: "assistant", status: "success" },
                { id: "m2", role: "user", status: "success" },
                { id: "m3", role: "assistant", status: "success" },
            ]),
        ).toStrictEqual({ id: "m3", index: 3 });
    });

    it("skips a reply that is still streaming or failed, and a user message", () => {
        expect(
            lastCompletedReply([
                { id: "m0", role: "user", status: "success" },
                { id: "m1", role: "assistant", status: "success" },
                { id: "m2", role: "user", status: "success" },
                { id: "m3", role: "assistant", status: "streaming" },
            ]),
        ).toStrictEqual({ id: "m1", index: 1 });
        expect(lastCompletedReply([{ id: "m1", role: "assistant", status: "failed" }])).toBeNull();
    });

    it("is null for a chat with no finished reply", () => {
        expect(lastCompletedReply([])).toBeNull();
        expect(lastCompletedReply([{ id: "m0", role: "user", status: "success" }])).toBeNull();
    });
});

describe(forkGateRefusal, () => {
    it("lets a bare /fork through when the owner's chat has a finished reply and nothing streams", () => {
        expect(forkGateRefusal(READY)).toBeUndefined();
    });

    it("lets it through while the access read is still loading: the server refuses a non-owner", () => {
        expect(forkGateRefusal({ ...READY, isOwner: undefined })).toBeUndefined();
    });

    it.each([
        ["a new chat", { threadId: undefined }, "no_thread"],
        ["text after the command", { text: "/fork try another way" }, "has_text"],
        ["files attached to the draft", { hasFiles: true }, "has_files"],
        ["a reply that streams", { isStreaming: true }, "busy"],
        ["no finished reply", { target: null }, "no_reply"],
        ["a chat that is not the person's", { isOwner: false }, "not_owner"],
    ])("refuses %s", (_label: string, overrides: Partial<Gate>, refusal: string) => {
        expect(forkGateRefusal({ ...READY, ...overrides })).toBe(refusal);
    });

    it("names a new chat before anything else, then text, then a running reply", () => {
        expect(forkGateRefusal({ ...READY, isStreaming: true, target: null, text: "/fork x", threadId: undefined })).toBe("no_thread");
        expect(forkGateRefusal({ ...READY, isStreaming: true, target: null, text: "/fork x" })).toBe("has_text");
        expect(forkGateRefusal({ ...READY, isStreaming: true, target: null })).toBe("busy");
    });
});

describe(forkRefusalOf, () => {
    it.each([
        [{ code: "FORBIDDEN" }, "not_owner"],
        [{ code: "UNAUTHORIZED" }, "not_owner"],
        [{ code: "THREAD_LOCKED" }, "locked"],
        [{ code: "NOT_FOUND" }, "unavailable"],
        [{ code: "BAD_REQUEST" }, "unavailable"],
        [{ code: "CONFLICT" }, "unavailable"],
        [{ code: "TOO_MANY_REQUESTS" }, "rate_limited"],
        [{ code: "INTERNAL_SERVER_ERROR" }, "failed"],
        [{ code: "X", data: { code: "FORBIDDEN" } }, "not_owner"],
        [new Error("offline"), "failed"],
        [undefined, "failed"],
    ])("reads %j as %s", (error: unknown, refusal: string) => {
        expect(forkRefusalOf(error)).toBe(refusal);
    });
});

describe(clearsDraftAfterFork, () => {
    const SAME = { currentThreadId: "a", draft: "/fork", mounted: true, startedThreadId: "a" };

    it("clears the bare command in the composer it was run from, still on the same chat", () => {
        expect(clearsDraftAfterFork(SAME)).toBe(true);
        expect(clearsDraftAfterFork({ ...SAME, draft: "  /FORK " })).toBe(true);
    });

    it("leaves another chat's draft, even the same word, and a draft changed since", () => {
        expect(clearsDraftAfterFork({ ...SAME, currentThreadId: "b" })).toBe(false);
        expect(clearsDraftAfterFork({ ...SAME, currentThreadId: undefined })).toBe(false);
        expect(clearsDraftAfterFork({ ...SAME, draft: "/fork and more" })).toBe(false);
        expect(clearsDraftAfterFork({ ...SAME, draft: "" })).toBe(false);
    });

    it("leaves the draft once the composer is gone", () => {
        expect(clearsDraftAfterFork({ ...SAME, mounted: false })).toBe(false);
    });
});
