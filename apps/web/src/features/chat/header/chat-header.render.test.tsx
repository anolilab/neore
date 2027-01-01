// @vitest-environment jsdom

import { DEFAULT_THREAD_TITLE } from "@neore/ai/constants";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { beginTitleSave, settleTitleSave } from "@/features/chat/core/lib/thread-title-saves";
import useThreadStore from "@/features/chat/core/stores/thread-store";

import ChatSiteHeader from "./chat-header";

// The server's copy of the thread's title, as the header's query reads it.
const server = vi.hoisted(() => {
    return { id: "t1", title: "Original" as string };
});

const updateThread = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        Trans: ({ children }: { children?: unknown }) => children,
        useLingui: () => {
            return { i18n: { _: (value: string | { id?: string }) => (typeof value === "string" ? value : (value.id ?? "")) }, t };
        },
    };
});

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

// The direct commit dialog reads the backend client and the chat's messages: the header test is about the title and the prompt route.
vi.mock("./direct-commit", () => {
    return { default: () => null };
});

// The worktree chip reads the thread's session: it has its own test (`host-worktree.render.test.tsx`).
vi.mock("@/features/chat/host/host-worktree", () => {
    return { default: () => null };
});
// So does the chip of the chat's saved work (`handoff/handoff-dialog.render.test.tsx`).
vi.mock("@/features/chat/handoff/handoff-branch", () => {
    return { default: () => null };
});

vi.mock("@neore/ui/components/sidebar", () => {
    return { SidebarTrigger: () => null };
});

vi.mock("@neore/ui/components/theme-toggle", () => {
    return { default: () => null };
});

vi.mock("@/features/auth/components/anonymous/anonymous-user-banner", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/core/hooks/use-threads", () => {
    return { useUpdateThread: () => updateThread };
});

// Where the thread runs (`runner: "host"` is a chat on a computer); set per test.
const thread = vi.hoisted(() => {
    return { runner: undefined as string | undefined };
});

const prefill = vi.hoisted(() => vi.fn());

// Whether this thread's composer is on the page to take a prompt (the commit action waits for it).
const composer = vi.hoisted(() => {
    return { takes: true };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill, useComposerTakesPrefill: () => composer.takes };
});

vi.mock("@/features/chat/core/hooks/use-validated-thread", () => {
    return {
        useValidatedThread: () => {
            return {
                actualThreadId: server.id,
                isValid: true,
                threadData: { model: "model-a", runner: thread.runner, title: server.title },
                validThreadId: server.id,
            };
        },
    };
});

vi.mock("@/features/chat/group/group-participant-bar", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/sharing/thread-share-button", () => {
    return { default: () => null };
});

// Whether the details panel shows the thread's context box, which lists the linked pull requests itself.
const panel = vi.hoisted(() => {
    return { contextShown: false };
});

vi.mock("@/features/chat/sidebar/use-thread-context-shown", () => {
    return { useThreadContextShown: () => panel.contextShown };
});

vi.mock("@/features/develop/components/thread-pull-requests", () => {
    return { default: () => <span data-testid="header-pull-requests" /> };
});

vi.mock("@/features/layout/components/site-header", () => {
    return { default: ({ children }: { children?: unknown }) => children };
});

vi.mock("./kb-attachment-button", () => {
    return { default: () => null };
});

vi.mock("./temporary-chat-dropdown", () => {
    return { default: () => null };
});

vi.mock("./thread-download-button", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/image-gallery/thread-images-button", () => {
    return { default: () => null };
});

describe("ChatSiteHeader's linked pull requests", () => {
    it("shows them while the context box is not on screen, so the Link entry stays reachable", () => {
        panel.contextShown = false;
        render(<ChatSiteHeader threadId="t1" />);

        expect(screen.getByTestId("header-pull-requests")).toBeTruthy();
    });

    it("leaves them to the context box while it is on screen, so they show once", () => {
        panel.contextShown = true;
        render(<ChatSiteHeader threadId="t1" />);

        expect(screen.queryByTestId("header-pull-requests")).toBeNull();
        panel.contextShown = false;
    });
});

describe("ChatSiteHeader's commit action", () => {
    it("is offered on a chat that runs on a computer, and puts the commit prompt into its composer without sending it", () => {
        thread.runner = "host";
        prefill.mockClear();
        render(<ChatSiteHeader threadId="t1" />);

        fireEvent.click(screen.getByRole("button", { name: "Commit and open a pull request" }));

        expect(prefill).toHaveBeenCalledTimes(1);
        expect(prefill.mock.calls[0]?.[0]).toBe("t1");
        expect(String(prefill.mock.calls[0]?.[1])).toContain("Do not force-push");
        thread.runner = undefined;
    });

    it("is not offered on a cloud chat", () => {
        thread.runner = undefined;
        render(<ChatSiteHeader threadId="t1" />);

        expect(screen.queryByRole("button", { name: "Commit and open a pull request" })).toBeNull();
    });

    it("is not offered while the chat's composer is not on the page to take the prompt", () => {
        thread.runner = "host";
        composer.takes = false;
        render(<ChatSiteHeader threadId="t1" />);

        expect(screen.queryByRole("button", { name: "Commit and open a pull request" })).toBeNull();
        composer.takes = true;
        thread.runner = undefined;
    });
});

describe("ChatSiteHeader after a rename from the list", () => {
    it("shows the list's new title on the next render, after the header itself has renamed the chat", async () => {
        server.title = "Original";

        const { rerender } = render(<ChatSiteHeader threadId="t1" />);

        // The header renames the chat itself: edit, type, save.
        fireEvent.click(screen.getByText("Original"));
        fireEvent.change(screen.getByDisplayValue("Original"), { target: { value: "Mine" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByText("Mine")).toBeTruthy();

        // The thread list then renames the chat, through the same save coordinator and metadata as its dialog does.
        const order = beginTitleSave("t1", "Theirs", "Mine", false);
        const shown = settleTitleSave("t1", order, "saved");

        useThreadStore.getState().setThreadMetadata((previous) => {
            const current = previous.get("t1");

            if (!current || shown === undefined) {
                return previous;
            }

            return new Map(previous).set("t1", { ...current, title: shown });
        });
        server.title = "Theirs";

        rerender(<ChatSiteHeader threadId="t1" />);

        expect(screen.getByText("Theirs")).toBeTruthy();
        expect(screen.queryByText("Mine")).toBeNull();
    });

    it("re-renders when a list rename settles, even with no metadata entry for the thread", async () => {
        server.id = "t2";
        server.title = "Old";
        useThreadStore.setState({ threadMetadata: new Map() });

        render(<ChatSiteHeader threadId="t2" />);
        expect(screen.getByText("Old")).toBeTruthy();

        // The list starts a rename: the server has not applied it, so the header still shows the old title.
        let order = 0;

        act(() => {
            order = beginTitleSave("t2", "New", "Old", false);
        });
        expect(screen.getByText("Old")).toBeTruthy();

        // The rename settles. No metadata is written and no prop changes: the header must re-render by itself.
        act(() => {
            settleTitleSave("t2", order, "saved");
        });

        expect(await screen.findByText("New")).toBeTruthy();
    });
});

describe("ChatSiteHeader on a chat nobody has named", () => {
    it("shows the app's words for a new chat and saves nothing when they are left as they are", async () => {
        const user = userEvent.setup();

        server.id = "t3";
        server.title = DEFAULT_THREAD_TITLE;
        updateThread.mockClear();
        render(<ChatSiteHeader threadId="t3" />);

        await user.click(screen.getByText("New chat"));
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(updateThread).not.toHaveBeenCalled();
    });

    it("keeps an automatic title that arrived while the editor was open and unchanged", async () => {
        const user = userEvent.setup();

        server.id = "t4";
        server.title = DEFAULT_THREAD_TITLE;
        updateThread.mockClear();

        const { rerender } = render(<ChatSiteHeader threadId="t4" />);

        await user.click(screen.getByText("New chat"));
        server.title = "Trip to Rome";
        rerender(<ChatSiteHeader threadId="t4" />);
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(updateThread).not.toHaveBeenCalled();
        expect(screen.getByText("Trip to Rome")).toBeTruthy();
    });
});
