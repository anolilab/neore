// @vitest-environment jsdom

import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { composeDiffComments } from "@/features/chat/host/diff-comments";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";

import EditComposer from "./edit-composer";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
const harness = vi.hoisted(() => {
    return { messages: [] as unknown[], sendHostMessage: vi.fn(), stopEditing: vi.fn(), thread: undefined as { runner?: string } | undefined };
});

vi.mock("@/features/chat/host/host-send", () => {
    return { MAX_HOST_PROMPT_CHARS: 30_000, sendHostMessage: harness.sendHostMessage };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { editMessage: vi.fn() };
        },
        useChatMessages: () => {
            return { messages: harness.messages };
        },
        useChatThread: () => {
            return { thread: harness.thread, threadId: "t1" };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-validated-thread", () => {
    return { isValidThreadId: () => true };
});
vi.mock("@/features/chat/core/stores/chat-ui-store", () => {
    return { useChatUIStore: (select: (state: { stopEditing: () => void }) => unknown) => select({ stopEditing: harness.stopEditing }) };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                agent: {
                    branches: {
                        editAssistantReply: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutateAsync: vi.fn() };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const long = "x".repeat(MAX_PROMPT_CHARS + 1);
const messageOf = (role: "assistant" | "user") => ({ id: "m1", role, text: long }) as never;

describe("EditComposer length cap", () => {
    it("blocks saving a user message over the cap and links the notice to the field", () => {
        render(<EditComposer message={messageOf("user")} />);

        const field = screen.getByRole("textbox");

        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(field.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("leaves the field valid under the cap", () => {
        render(<EditComposer message={messageOf("user")} />);

        const field = screen.getByRole("textbox");

        fireEvent.change(field, { target: { value: "short" } });

        expect(field.getAttribute("aria-invalid")).toBe("false");
        expect(field.getAttribute("aria-describedby")).toBeNull();
    });

    it("lets a long assistant reply be saved", () => {
        render(<EditComposer message={messageOf("assistant")} />);

        expect(screen.queryByRole("alert")).toBeNull();
        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
    });
});

describe("EditComposer in a coding-agent chat", () => {
    afterEach(() => {
        harness.thread = undefined;
        harness.messages = [];
        harness.sendHostMessage.mockReset();
        harness.stopEditing.mockReset();
        useDiffCommentStore.setState({ drafts: {}, editing: {} });
    });

    it("sends the changed prompt in place of the earlier one, and stays open when the computer cannot take it", async () => {
        harness.thread = { runner: "host" };
        harness.sendHostMessage.mockResolvedValueOnce({ error: "turn_running", ok: false }).mockResolvedValueOnce({ ok: true });
        render(<EditComposer message={{ id: "m1", role: "user", text: "Fix the bug" } as never} />);

        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix both bugs" } });
        fireEvent.click(screen.getByRole("button", { name: "Send from here" }));

        await waitFor(() => expect(harness.sendHostMessage).toHaveBeenCalledTimes(1));
        await waitFor(() => expect((screen.getByRole("button", { name: "Send from here" }) as HTMLButtonElement).disabled).toBe(false));
        expect(harness.stopEditing).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Send from here" }));

        await waitFor(() => expect(harness.stopEditing).toHaveBeenCalledTimes(1));

        const [first, second] = harness.sendHostMessage.mock.calls.map(([input]) => input as Record<string, unknown>);

        expect(first).toMatchObject({ fromMessageId: "m1", text: "Fix both bugs", threadId: "t1" });
        // The same words are the same message, so an answer that was lost is not sent twice.
        expect(second?.["requestId"]).toBe(first?.["requestId"]);
    });

    it("opens a review sent from the diff as its comments again, on the reply they were made on", async () => {
        const patch = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-const a = 1;", "+const a = 2;"].join("\n");
        const comment = {
            id: "c1",
            messageId: "reply-1",
            path: "src/a.ts",
            range: { from: 1, hunk: "@@ -1 +1 @@", lineIds: ["x"], quoted: ["+const a = 2;"], side: "new" as const, to: 1 },
            text: "Why two?",
        };
        const sent = composeDiffComments([comment]);
        const review = { id: "m2", role: "user", text: sent.ok ? sent.text : "" };

        harness.thread = { runner: "host" };
        harness.messages = [{ hostChanges: { files: [{ added: 1, path: "src/a.ts", removed: 1 }], patch }, id: "reply-1", role: "assistant" }, review];
        render(<EditComposer message={review as never} />);

        await waitFor(() => expect(harness.stopEditing).toHaveBeenCalled());

        const { drafts, editing } = useDiffCommentStore.getState();

        expect(editing).toEqual({ t1: "m2" });
        expect(drafts["t1"]).toHaveLength(1);
        expect(drafts["t1"]?.[0]).toMatchObject({
            messageId: "reply-1",
            path: "src/a.ts",
            range: { from: 1, quoted: ["+const a = 2;"], to: 1 },
            text: "Why two?",
        });
        expect(screen.queryByRole("textbox")).toBeNull();
    });
});
