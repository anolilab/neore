// @vitest-environment jsdom

import { MAX_PROMPT_CHARS } from "@neore/ai/constants";
import { composeDiffComments } from "@neore/client-runtime";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const calls = vi.hoisted(() => {
    return { editMessage: vi.fn(), editReply: vi.fn(), stopEditing: vi.fn() };
});

const harness = vi.hoisted(() => {
    return { messages: [] as unknown[], sendHostMessage: vi.fn(), thread: undefined as { runner?: string } | undefined };
});

vi.mock("@/features/chat/host/host-send", () => {
    return { sendHostMessage: harness.sendHostMessage };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { editMessage: calls.editMessage };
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
    return { useChatUIStore: (select: (state: { stopEditing: () => void }) => unknown) => select({ stopEditing: calls.stopEditing }) };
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
            return { isPending: false, mutateAsync: calls.editReply };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const long = "x".repeat(MAX_PROMPT_CHARS + 1);
const messageOf = (role: "assistant" | "user") => ({ id: "m1", parts: [{ text: long, type: "text" }], role, text: long }) as never;

describe("EditComposer length cap", () => {
    it("blocks saving a user message over the cap and links the notice to the field", () => {
        render(<EditComposer message={messageOf("user")} />);

        const field = screen.getByRole("textbox");

        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(field.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
        expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("leaves the field valid under the cap", async () => {
        const user = userEvent.setup();

        render(<EditComposer message={messageOf("user")} />);

        const field = screen.getByRole("textbox");

        await user.clear(field);
        await user.type(field, "short");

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
        calls.stopEditing.mockReset();
        useDiffCommentStore.setState({ drafts: {}, editing: {}, focusDue: {} });
    });

    it("sends the changed prompt in place of the earlier one, and stays open when the computer cannot take it", async () => {
        harness.thread = { runner: "host" };
        harness.sendHostMessage.mockResolvedValueOnce({ error: "turn_running", ok: false }).mockResolvedValueOnce({ ok: true });
        render(<EditComposer message={{ id: "m1", parts: [{ text: "Fix the bug", type: "text" }], role: "user", text: "Fix the bug" } as never} />);

        await userEvent.clear(screen.getByRole("textbox"));
        await userEvent.type(screen.getByRole("textbox"), "Fix both bugs");
        await userEvent.click(screen.getByRole("button", { name: "Send from here" }));

        await waitFor(() => expect(harness.sendHostMessage).toHaveBeenCalledTimes(1));
        await waitFor(() => expect((screen.getByRole("button", { name: "Send from here" }) as HTMLButtonElement).disabled).toBe(false));
        expect(calls.stopEditing).not.toHaveBeenCalled();

        await userEvent.click(screen.getByRole("button", { name: "Send from here" }));

        await waitFor(() => expect(calls.stopEditing).toHaveBeenCalledTimes(1));

        const [first, second] = harness.sendHostMessage.mock.calls.map(([input]) => input as Record<string, unknown>);

        expect(first).toMatchObject({ fromMessageId: "m1", text: "Fix both bugs", threadId: "t1" });
        // The same words are the same message, so an answer that was lost is not sent twice.
        expect(second?.["requestId"]).toBe(first?.["requestId"]);
    });

    it.each([
        ["is", undefined, true],
        ["is not", { neore: { notTyped: { draft: "computer" } } }, undefined],
    ])("says that the person typed it when the earlier prompt %s free of a not-typed mark", async (_name, providerMetadata, expected) => {
        harness.thread = { runner: "host" };
        harness.sendHostMessage.mockResolvedValue({ ok: true });
        render(
            <EditComposer
                message={{ id: "m1", parts: [{ providerMetadata, text: "Fix the bug", type: "text" }], role: "user", text: "Fix the bug" } as never}
            />,
        );

        await userEvent.type(screen.getByRole("textbox"), " now");
        await userEvent.click(screen.getByRole("button", { name: "Send from here" }));

        await waitFor(() => expect(harness.sendHostMessage).toHaveBeenCalledTimes(1));
        expect((harness.sendHostMessage.mock.calls[0]?.[0] as { typed?: boolean }).typed).toBe(expected);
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

        await waitFor(() => expect(calls.stopEditing).toHaveBeenCalled());

        const { drafts, editing } = useDiffCommentStore.getState();

        expect(editing["t1"]?.messageId).toBe("m2");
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

describe("EditComposer with attachments", () => {
    it("opens with what was typed, not a document's text, and says that what is attached stays", () => {
        const document = "[Document: prices.pdf]\n\nRooms cost 90 euros";
        const message = {
            id: "m2",
            parts: [
                { text: document, type: "text" },
                { text: "which is cheapest?", type: "text" },
                { mediaType: "image/png", type: "file", url: "https://files.test/room.png" },
            ],
            role: "user",
            text: `${document} which is cheapest?`,
        } as never;

        render(<EditComposer message={message} />);

        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("which is cheapest?");
        expect(screen.getByText("What is attached stays with this message.")).toBeTruthy();
    });
});

describe("EditComposer submit", () => {
    const openOn = (role: "assistant" | "user") => {
        const view = render(<EditComposer message={{ id: "m1", parts: [], role, text: "before" } as never} />);
        const field = screen.getByRole<HTMLTextAreaElement>("textbox");

        fireEvent.change(field, { target: { value: "after" } });

        return { field, view };
    };
    /** A save that is answered when the test says so. */
    const heldSave = (save: typeof calls.editMessage) => {
        const answer: { settle: (isTaken: boolean) => void } = { settle: () => {} };

        save.mockImplementation(
            async () =>
                await new Promise<boolean>((resolve) => {
                    answer.settle = resolve;
                }),
        );

        return async (isTaken: boolean) => {
            await act(async () => answer.settle(isTaken));
        };
    };

    beforeEach(() => {
        calls.editMessage.mockReset();
        calls.editReply.mockReset();
        calls.stopEditing.mockReset();
    });

    it("keeps the new text when the edit is not taken, and can send it again", async () => {
        const user = userEvent.setup();

        const settle = heldSave(calls.editMessage);
        const { field } = openOn("user");

        act(() => {
            field.focus();
        });
        await user.keyboard("{Enter}");
        expect(field.readOnly).toBe(true);
        await settle(false);

        expect(calls.stopEditing).not.toHaveBeenCalled();
        expect(field.value).toBe("after");

        act(() => {
            field.focus();
        });
        await user.keyboard("{Enter}");
        await settle(true);

        expect(calls.editMessage).toHaveBeenCalledTimes(2);
        expect(calls.stopEditing).toHaveBeenCalledTimes(1);
    });

    it.each(["user", "assistant"] as const)("saves once when Enter is pressed twice (%s)", async (role) => {
        const save = role === "user" ? calls.editMessage : calls.editReply;
        const settle = heldSave(save);
        const { field } = openOn(role);

        // One batch: the second press comes before the first is rendered.
        act(() => {
            field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
            field.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
        });
        await settle(true);

        expect(save).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["Enter", { isComposing: true }],
        ["Escape", { isComposing: true }],
        ["Escape", { keyCode: 229 }],
    ])("leaves %s to an input method that is composing (%o)", (key, composing) => {
        const { field } = openOn("user");

        fireEvent.keyDown(field, { key, ...composing });

        expect(calls.editMessage).not.toHaveBeenCalled();
        expect(calls.stopEditing).not.toHaveBeenCalled();
    });

    it("closes nothing when it was closed while the save ran", async () => {
        const user = userEvent.setup();

        const settle = heldSave(calls.editMessage);
        const { field, view } = openOn("user");

        act(() => {
            field.focus();
        });
        await user.keyboard("{Enter}");
        view.unmount();
        await settle(true);

        expect(calls.stopEditing).not.toHaveBeenCalled();
    });
});

describe("EditComposer with a voice note", () => {
    it("opens with what was typed, not what was said, and says the note stays", () => {
        const message = {
            id: "m2",
            parts: [
                { text: "about the launch", type: "text" },
                { providerMetadata: { neore: { voiceTranscript: true } }, text: "Move the review", type: "text" },
                { mediaType: "audio/wav", type: "file", url: "https://files.test/n" },
            ],
            role: "user",
            text: "about the launch Move the review",
        } as never;

        render(<EditComposer message={message} />);

        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("about the launch");
        expect(screen.getByText("The voice note stays with this message.")).toBeTruthy();
    });
});
