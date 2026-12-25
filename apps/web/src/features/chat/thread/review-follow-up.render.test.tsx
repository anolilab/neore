// @vitest-environment jsdom

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { composeDiffComments } from "@/features/chat/host/diff-comments";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";

import ReviewFollowUp from "./review-follow-up";

const harness = vi.hoisted(() => {
    return { messages: [] as unknown[], thread: {} as { runner?: string; userId?: string }, viewer: "owner" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: harness.viewer } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { isStreaming: false, messages: harness.messages };
        },
        useChatThread: () => {
            return { thread: harness.thread, threadId: "t1" };
        },
    };
});
// The draft reaches for the backend; it has its own suite (`host/diff-comments.render.test.tsx`).
vi.mock("@/features/chat/host/diff-comments-draft", () => {
    return { default: () => null };
});

// The dialog's scroll area measures itself; jsdom has no layout.
/* eslint-disable class-methods-use-this -- an inert stand-in */
class InertResizeObserver {
    public disconnect(): void {}

    public observe(): void {}

    public unobserve(): void {}
}
/* eslint-enable class-methods-use-this */

const COMMENT_BUTTON = /^Comment/u;

const composed = composeDiffComments([
    { id: "1", messageId: "r0", path: "a.ts", text: "<b>Why?</b>" },
    { id: "2", messageId: "r0", path: "c.ts", text: "Split this" },
]);
const review = { id: "review", role: "user", status: "success", text: composed.ok ? composed.text : "" };
const replyOf = (id: string) => {
    return {
        hostChanges: { files: [{ added: 1, path: "a.ts", removed: 1 }], patch: `--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+${id}\n` },
        id,
        role: "assistant",
        status: "success",
        text: "Done",
    };
};

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", InertResizeObserver);
    useDiffCommentStore.setState({ drafts: {} });
    harness.messages = [review, replyOf("r1"), replyOf("r2")];
    harness.thread = { runner: "host", userId: "owner" };
    harness.viewer = "owner";
});

describe("what followed a review", () => {
    it("says for each comment whether its file changed, and takes a new comment to the reply whose diff it is on", async () => {
        const user = userEvent.setup();

        render(<ReviewFollowUp message={review as never} />);

        const [first, second] = screen.getAllByRole("listitem");

        expect(first?.textContent).toBe("a.ts<b>Why?</b>Changed after the review");
        expect(second?.textContent).toBe("c.tsSplit thisNo change recorded since");

        const opener = screen.getByRole("button", { name: "Open later changes" });

        await user.click(opener);

        const later = within(screen.getByRole("region", { name: "Reply 2 after the review" }));

        await user.click(later.getByRole("option", { name: "Line 1, added: +r2" }));
        await user.click(later.getByRole("button", { name: "Comment on lines 1" }));
        await user.type(later.getByRole("textbox"), "Still wrong{Control>}{Enter}{/Control}");

        expect(useDiffCommentStore.getState().drafts.t1).toMatchObject([{ messageId: "r2", path: "a.ts", range: { quoted: ["+r2"] }, text: "Still wrong" }]);

        await user.click(screen.getByRole("button", { name: "Close" }));

        await vi.waitFor(() => expect(opener.matches(":focus")).toBe(true));
    });

    it("is read-only for a viewer the thread is shared with", async () => {
        harness.viewer = "guest";
        // Their copy of the thread does not say what runs it.
        harness.thread = { userId: "owner" };

        const user = userEvent.setup();

        render(<ReviewFollowUp message={review as never} />);
        await user.click(screen.getByRole("button", { name: "Open later changes" }));

        expect(screen.getAllByTestId("host-changes-patch")).toHaveLength(2);
        expect(screen.queryByRole("option")).toBeNull();
        expect(screen.queryByRole("button", { name: COMMENT_BUTTON })).toBeNull();
    });

    it("shows nothing in a chat no coding agent runs", () => {
        harness.messages = [review, { ...replyOf("r1"), hostChanges: undefined }];
        harness.thread = { userId: "owner" };

        render(<ReviewFollowUp message={review as never} />);

        expect(screen.queryByRole("region")).toBeNull();
    });
});
