// @vitest-environment jsdom

import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeDiffComments } from "@/features/chat/host/diff-comments";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";

import ReviewFollowUp from "./review-follow-up";
import { TURN_SETTLE_MS } from "./use-turn-state";

const harness = vi.hoisted(() => {
    return {
        messages: [] as unknown[],
        stream: null as { streamId: string } | null | undefined,
        thread: {} as { runner?: string; userId?: string },
        viewer: "owner",
    };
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
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { chat: { streaming: { getActiveStreamForThread: { queryOptions: vi.fn() } } } };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useQuery: () => {
            return { data: harness.stream };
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

const KEYS_HINT = /^Press J or K/u;
const COMMENT_BUTTON = /^Comment/u;

const composed = composeDiffComments([
    { id: "1", messageId: "r0", path: "a.ts", text: "<b>Why?</b>" },
    { id: "2", messageId: "r0", path: "c.ts", text: "Split this" },
]);
const review = { id: "review", parts: [], role: "user", status: "success", text: composed.ok ? composed.text : "" };
const replyOf = (id: string) => {
    return {
        hostChanges: { files: [{ added: 1, path: "a.ts", removed: 1 }], patch: `--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+${id}\n` },
        id,
        parts: [],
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
    harness.stream = null;
});

afterEach(() => {
    vi.useRealTimers();
});

describe("what followed a review", () => {
    it("says for each comment whether its file changed, and takes a new comment to the reply whose diff it is on", async () => {
        const user = userEvent.setup();

        render(<ReviewFollowUp message={review as never} />);

        const [first, second] = screen.getAllByRole("listitem");

        expect(first?.textContent).toBe("a.ts<b>Why?</b>Changed after the review");
        expect(screen.getByText("1 of 2 commented files changed")).toBeTruthy();
        expect(second?.textContent).toBe("c.tsSplit thisNo change recorded since");

        const opener = screen.getByRole("button", { name: "Open later changes" });

        await user.click(opener);

        const later = within(screen.getByRole("region", { name: "Reply 2" }));

        await user.click(later.getByRole("button", { name: "Reply 2 Done" }));
        await user.click(later.getByRole("option", { name: "Line 1, added: +r2" }));
        await user.click(later.getByRole("button", { name: "Comment on lines 1" }));
        await user.type(later.getByRole("textbox"), "Still wrong{Control>}{Enter}{/Control}");

        expect(useDiffCommentStore.getState().drafts.t1).toMatchObject([{ messageId: "r2", path: "a.ts", range: { quoted: ["+r2"] }, text: "Still wrong" }]);

        await user.click(screen.getByRole("button", { name: "Close" }));

        await vi.waitFor(() => expect(opener.matches(":focus")).toBe(true));
    });

    it("opens a comment's row at its file in the latest reply that wrote it, and gives the focus back to the row", async () => {
        const user = userEvent.setup();

        Element.prototype.scrollIntoView = vi.fn();
        render(<ReviewFollowUp message={review as never} />);

        // A file no reply wrote has nothing to open.
        expect(screen.queryByRole("button", { name: "Open the change to c.ts" })).toBeNull();

        const row = screen.getByRole("button", { description: "<b>Why?</b>", name: "Open the change to a.ts" });

        await user.click(row);

        expect(screen.getByRole("button", { name: "Reply 1 Done" }).getAttribute("aria-expanded")).toBe("false");
        expect(screen.getByRole("button", { name: "Reply 2 Done" }).getAttribute("aria-expanded")).toBe("true");
        expect(screen.getAllByTestId("host-changes-patch")).toHaveLength(1);
        await vi.waitFor(() => expect(screen.getByRole("region", { name: "Changes to a.ts" }).matches(":focus")).toBe(true));
        // Open, the reply names its file once: in the header of its diff.
        expect(within(screen.getByRole("region", { name: "Reply 2" })).getAllByText("a.ts")).toHaveLength(1);
        expect(within(screen.getByRole("region", { name: "Changes to a.ts" })).getByText("Commented in the review")).toBeTruthy();

        await user.keyboard("{Escape}");
        await vi.waitFor(() => expect(row.matches(":focus")).toBe(true));
    });

    it("goes to the file's row where the diff was not kept", async () => {
        const user = userEvent.setup();

        Element.prototype.scrollIntoView = vi.fn();
        harness.messages = [
            review,
            replyOf("r1"),
            { ...replyOf("r2"), hostChanges: { files: [{ added: 9, path: "a.ts", removed: 0 }], patch: { tooLarge: true } } },
        ];
        render(<ReviewFollowUp message={review as never} />);
        await user.click(screen.getByRole("button", { name: "Open the change to a.ts" }));

        const listed = within(screen.getByRole("region", { name: "Reply 2" })).getByRole("listitem");

        await vi.waitFor(() => expect(listed.matches(":focus")).toBe(true));
    });

    it("draws a reply's diff only once it is opened, and keeps a comment being written when it is closed again", async () => {
        const user = userEvent.setup();

        harness.messages = [
            review,
            { ...replyOf("r0"), hostChanges: { files: [{ added: 9, path: "big.ts", removed: 0 }], patch: { tooLarge: true } } },
            replyOf("r1"),
            replyOf("r2"),
        ];
        render(<ReviewFollowUp message={review as never} />);
        await user.click(screen.getByRole("button", { name: "Open later changes" }));

        const first = screen.getByRole("button", { name: "Reply 2 Done" });
        const second = screen.getByRole("button", { name: "Reply 3 Done" });

        // The first reply that kept its diff is open; one that kept none has nothing to open.
        expect(screen.queryByRole("button", { name: "Reply 1 Done" })).toBeNull();
        expect(first.getAttribute("aria-expanded")).toBe("true");
        expect(second.getAttribute("aria-expanded")).toBe("false");
        expect(screen.getAllByTestId("host-changes-patch")).toHaveLength(1);
        expect(within(screen.getByRole("region", { name: "Reply 3" })).getByText("a.ts")).toBeTruthy();

        second.focus();
        await user.keyboard("{Enter}");
        expect(second.getAttribute("aria-expanded")).toBe("true");

        const later = within(screen.getByRole("region", { name: "Reply 3" }));

        await user.click(later.getByRole("button", { name: "Comment on file a.ts" }));
        await user.type(later.getByRole("textbox"), "Half a thought");
        await user.click(second);
        expect(later.queryByRole("textbox")).toBeNull();

        await user.click(second);
        expect(later.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Half a thought");
    });

    it("says no change was recorded only once the turn is known to have ended without a reply", () => {
        vi.useFakeTimers();
        harness.messages = [review];

        const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
        const isWaiting = () => screen.queryAllByText("No change reported yet").length === 2;
        const { rerender } = render(<ReviewFollowUp message={review as never} />);
        const show = (stream: typeof harness.stream) => {
            harness.stream = stream;
            rerender(<ReviewFollowUp message={{ ...review } as never} />);
        };

        // The message is here before its turn is.
        wait(TURN_SETTLE_MS - 1);
        expect(isWaiting()).toBe(true);

        show({ streamId: "s1" });
        wait(TURN_SETTLE_MS * 2);
        expect(isWaiting()).toBe(true);

        // The turn is gone before the reply it saved, if any, is here.
        show(null);
        wait(TURN_SETTLE_MS - 1);
        expect(isWaiting()).toBe(true);

        wait(1);
        expect(screen.getAllByText("No change recorded since")).toHaveLength(2);

        // The same turn is taken up again: its end is no more certain than the first time.
        show({ streamId: "s1" });
        show(null);
        expect(isWaiting()).toBe(true);
        wait(TURN_SETTLE_MS);
        expect(isWaiting()).toBe(false);

        // A prompt sent long after: its turn is not here yet either.
        harness.messages = [review, { id: "p1", parts: [], role: "user", status: "success", text: "And the docs?" }];
        show(null);
        expect(isWaiting()).toBe(true);
    });

    it("claims nothing while the read of the turn has not answered", () => {
        vi.useFakeTimers();
        harness.messages = [review];
        harness.stream = undefined;
        render(<ReviewFollowUp message={review as never} />);
        act(() => vi.advanceTimersByTime(TURN_SETTLE_MS * 2));

        expect(screen.getAllByText("No change reported yet")).toHaveLength(2);
    });

    describe("the review keys between the replies", () => {
        const heading = (number: number) => screen.getByRole("button", { name: `Reply ${String(number)} Done` });
        const isOpen = (number: number) => heading(number).getAttribute("aria-expanded");
        const inReply = (number: number) => within(screen.getByRole("region", { name: `Reply ${String(number)}` }));

        beforeEach(() => {
            Element.prototype.scrollIntoView = vi.fn();
            harness.messages = [review, replyOf("r1"), { ...replyOf("r2"), hostChanges: { files: [], patch: { tooLarge: true } } }, replyOf("r3")];
        });

        it("go from a heading into its diff and on to the next reply that has one, opening it only then, and back", async () => {
            const user = userEvent.setup();

            render(<ReviewFollowUp message={review as never} />);
            await user.click(screen.getByRole("button", { name: "Open later changes" }));
            act(() => heading(1).focus());
            await user.keyboard("k");
            expect(heading(1).matches(":focus")).toBe(true);

            await user.keyboard("j");
            expect(inReply(1).getByRole("option", { name: "Line 1, removed: -old" }).matches(":focus")).toBe(true);
            expect(isOpen(3)).toBe("false");

            await user.keyboard("j");
            expect(isOpen(3)).toBe("true");
            expect(inReply(3).getByRole("option", { name: "Line 1, removed: -old" }).matches(":focus")).toBe(true);

            await user.keyboard("jn");
            expect(inReply(3).getByRole("option", { name: "Line 1, removed: -old" }).matches(":focus")).toBe(true);

            await user.keyboard("k");
            expect(inReply(1).getByRole("option", { name: "Line 1, removed: -old" }).matches(":focus")).toBe(true);

            act(() => heading(3).focus());
            await user.keyboard("n");
            expect(inReply(3).getByRole("region", { name: "Changes to a.ts" }).matches(":focus")).toBe(true);

            await user.keyboard("p");
            expect(inReply(1).getByRole("region", { name: "Changes to a.ts" }).matches(":focus")).toBe(true);
        });

        it("work for a viewer the thread is shared with, and are explained once", async () => {
            const user = userEvent.setup();

            harness.viewer = "guest";
            render(<ReviewFollowUp message={review as never} />);
            await user.click(screen.getByRole("button", { name: "Open later changes" }));
            act(() => heading(1).focus());
            await user.keyboard("jj");

            expect(inReply(3).getByRole("group", { name: "Change: @@ -1,1 +1,1 @@" }).matches(":focus")).toBe(true);
            expect(screen.getAllByText(KEYS_HINT)).toHaveLength(1);
        });
    });

    it("is read-only for a viewer the thread is shared with", async () => {
        harness.viewer = "guest";
        // Their copy of the thread does not say what runs it.
        harness.thread = { userId: "owner" };

        const user = userEvent.setup();

        render(<ReviewFollowUp message={review as never} />);
        await user.click(screen.getByRole("button", { name: "Open later changes" }));

        await user.click(screen.getByRole("button", { name: "Reply 2 Done" }));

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
