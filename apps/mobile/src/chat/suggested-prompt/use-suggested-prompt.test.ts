import { describe, expect, it, vi } from "vitest";

import { answeredReplyId } from "./use-suggested-prompt";

// eslint-disable-next-line no-restricted-syntax -- only a pure function is under test, and the generated API is not
vi.mock(import("@neore/backend/api"), () => ({ api: {} } as never));

const row = (id: string, role: string, over: { isClear?: true; status?: string } = {}) => {
    return { id, role, status: "success", ...over };
};

describe(answeredReplyId, () => {
    it("is the newest saved reply that answers the person, past the chat's own notes", () => {
        expect(answeredReplyId([row("u1", "user"), row("a1", "assistant"), row("s1", "system")])).toBe("a1");
    });

    it.each([
        ["the last message is the person's", [row("a1", "assistant"), row("u1", "user")]],
        ["the reply is not saved yet", [row("u1", "user"), row("a1", "assistant", { status: "streaming" })]],
        ["nothing was asked", [row("a1", "assistant")]],
        ["the chat was cleared since", [row("u1", "user"), row("a1", "assistant"), row("s1", "system", { isClear: true })]],
        ["the question lies before the clear", [row("u1", "user"), row("s1", "system", { isClear: true }), row("a1", "assistant")]],
    ])("is none when %s", (_case, rows) => {
        expect(answeredReplyId(rows)).toBeUndefined();
    });
});
