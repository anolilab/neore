// @vitest-environment jsdom
import { api } from "@neore/backend/api";
import type { RouterHistory } from "@tanstack/react-router";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mayComposerTakeFocus, watchComposerAutofocus } from "@/features/chat/thread/composer-autofocus";

const deleteBranch = vi.fn();
// The stored settings the hook reads; `undefined` is a user who has never saved them.
const settings = vi.hoisted(() => {
    return { pending: false, value: undefined as Record<string, boolean> | undefined };
});
// Every thread mutation the hook sends, in order: the confirmation tests check what reached the server.
const calls: { args: { threadId?: string; threadIds?: string[] }; fn: string }[] = [];
// The chat the person has open; a test changes it to show a pending confirmation does not follow them.
const openChat = vi.hoisted(() => {
    return { id: "root" as string | undefined };
});
const deleteThreadMetadata = vi.fn();
const removeOptimisticDeletion = vi.fn();
const navigate = vi.fn();
const undone: string[] = [];
const successes: ReactNode[] = [];
const errors: ReactNode[] = [];
// What `deleteThreads` answers next: a count (all requested, unless `deleted` says fewer), or a refusal.
const bulk: { busyRounds: string[][]; deleted?: number; refuse: boolean } = { busyRounds: [], refuse: false };
// Chats whose unpin the server refuses.
const unpinRefused = new Set<string>();
const forgetDeletedChats = vi.fn(async (_ids: string[]) => undefined);

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => {
            const [before, after] = (count === 1 ? forms.one : forms.other).split("#", 2);

            return `${before}${count}${after ?? ""}`;
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { fn: string }) => {
            return {
                mutateAsync: async (args: { threadId?: string; threadIds?: string[] }) => {
                    calls.push({ args, fn: options.fn });

                    if (options.fn === "undoDelete") {
                        undone.push(args.threadId!);

                        return undefined;
                    }

                    if (options.fn === "unpinThreads") {
                        if (args.threadIds!.every((id) => unpinRefused.has(id))) {
                            throw new Error("FORBIDDEN");
                        }

                        return { failedThreadIds: args.threadIds!.filter((id) => unpinRefused.has(id)) };
                    }

                    if (options.fn === "deleteThreads") {
                        if (bulk.refuse) {
                            throw new Error("FORBIDDEN");
                        }

                        // A model request is being sent for the chats a round names: the server leaves them out and says so.
                        const busy = bulk.busyRounds.shift();

                        if (busy !== undefined) {
                            const deletedIds = args.threadIds!.filter((id) => !busy.includes(id));

                            return { busyIds: busy, deletedCount: deletedIds.length, deletedIds };
                        }

                        return { deletedCount: bulk.deleted ?? args.threadIds!.length };
                    }

                    return undefined;
                },
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => navigate };
});

vi.mock("@/lib/lunora/crpc", () => {
    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return { fn: name };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        deleteThreads: mutation("deleteThreads"),
                        pinThread: mutation("pin"),
                        unpinThread: mutation("unpin"),
                        unpinThreads: mutation("unpinThreads"),
                    },
                },
            };
        },
        useLunora: () => {
            return { query: vi.fn() };
        },
        useLunoraActionOptions: (ref: unknown) => {
            return { fn: ref === api.chat.functions.undoDeleteThread ? "undoDelete" : "updateThread" };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: settings.pending ? undefined : (settings.value ?? null) };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-thread-manager", () => {
    return {
        useThreadManager: () => {
            return { createBranch: vi.fn(), deleteBranch };
        },
    };
});

vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return {
        useCurrentThreadId: () => openChat.id,
        useOptimisticActions: () => {
            return {
                clearOptimisticPin: vi.fn(),
                clearOptimisticStatus: vi.fn(),
                removeOptimisticDeletion,
                setOptimisticPin: vi.fn(),
                setOptimisticStatus: vi.fn(),
            };
        },
        useThreadActions: () => {
            return { deleteThreadMetadata };
        },
    };
});

vi.mock("@/features/chat/split/split-layout-store", () => {
    return { forgetDeletedChats: async (ids: string[]) => forgetDeletedChats(ids), routeIsOn: () => true, survivingPaneAfterDelete: async () => undefined };
});

vi.mock("@/lib/toast", () => {
    return {
        showError: (message: ReactNode) => {
            errors.push(message);
        },
        showSuccess: (message: ReactNode) => {
            successes.push(message);
        },
    };
});

const { default: useThreadHandlers } = await import("./use-thread-handlers");

const BULK_UNPIN_DESCRIPTION = /3 chats will no longer be pinned/u;
const PARTIAL_DELETE_TOAST = /Failed to delete the chat\. 1 branch was deleted\./u;

const flush = () =>
    new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });

const setup = () => renderHook(() => useThreadHandlers(vi.fn(), "root")).result;

type Handlers = ReturnType<typeof useThreadHandlers>;

// Every render's handlers, so a test reads the hook as of its latest render.
const rendered = vi.fn<(handlers: Handlers) => void>();

/** Renders the hook with its confirmation dialog, so the dialog's buttons are in the document as the person sees them. */
const Confirmable = () => {
    const handlers = useThreadHandlers(vi.fn(), "root");

    rendered(handlers);

    return <>{handlers.confirmDialog}</>;
};

const current = (): Handlers => {
    const last = rendered.mock.lastCall;

    if (last === undefined) {
        throw new Error("the hook has not rendered");
    }

    return last[0];
};

// jsdom has no layout, so nothing has a client rect; the focus-handoff helpers ask whether a control is drawn (`thread-search-target.ts`).
Object.defineProperty(Element.prototype, "getClientRects", { configurable: true, value: () => [{}] });

describe("chat action confirmations", () => {
    beforeEach(() => {
        calls.length = 0;
        settings.value = undefined;
        settings.pending = false;
        openChat.id = "root";
        rendered.mockClear();
        unpinRefused.clear();
        successes.length = 0;
        errors.length = 0;
    });

    it("unpins at once by default, with no dialog", async () => {
        render(<Confirmable />);

        await act(async () => {
            current().handleUnpinThread("t1");
            await flush();
        });

        expect(calls).toStrictEqual([{ args: { threadId: "t1" }, fn: "unpin" }]);
        expect(screen.queryByText("Unpin this chat?")).toBeNull();
    });

    it("unpins at once when the unpin setting is saved as off", async () => {
        settings.value = { confirmBeforeUnpinChat: false };
        render(<Confirmable />);

        await act(async () => {
            current().handleUnpinThread("t1");
            await flush();
        });

        expect(calls).toStrictEqual([{ args: { threadId: "t1" }, fn: "unpin" }]);
    });

    it("asks before unpinning when the setting is on, and unpins only once confirmed", async () => {
        settings.value = { confirmBeforeUnpinChat: true };
        render(<Confirmable />);

        act(() => {
            current().handleUnpinThread("t1");
        });

        expect(screen.getByText("Unpin this chat?")).toBeTruthy();
        expect(calls).toHaveLength(0);

        fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
        await act(flush);

        expect(calls).toStrictEqual([{ args: { threadId: "t1" }, fn: "unpin" }]);
    });

    it("leaves the thread pinned when the unpin dialog is cancelled", async () => {
        settings.value = { confirmBeforeUnpinChat: true };
        render(<Confirmable />);

        act(() => {
            current().handleUnpinThread("t1");
        });

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(flush);

        expect(calls).toHaveLength(0);
    });

    it("asks before unpinning while the settings are still loading, so a missing answer skips no prompt", () => {
        settings.pending = true;
        render(<Confirmable />);

        act(() => {
            current().handleUnpinThread("t1");
        });

        expect(screen.getByText("Unpin this chat?")).toBeTruthy();
        expect(calls).toHaveLength(0);
    });

    describe("bulk unpin", () => {
        it("asks once for the whole batch, even with the single-chat setting off, and names the count", () => {
            settings.value = { confirmBeforeUnpinChat: false };
            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads(["t1", "t2", "t3"]);
            });

            expect(screen.getAllByText("Unpin 3 chats?")).toHaveLength(1);
            expect(screen.getByText(BULK_UNPIN_DESCRIPTION)).toBeTruthy();
            expect(calls).toHaveLength(0);
        });

        it("unpins every chat of the batch only once confirmed, then reports the count", async () => {
            const onDone = vi.fn();

            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads(["t1", "t2"], onDone);
            });

            fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
            await act(flush);

            // One call for the whole batch, so it counts once against the rate limit.
            expect(calls).toStrictEqual([{ args: { threadIds: ["t1", "t2"] }, fn: "unpinThreads" }]);
            expect(successes).toStrictEqual(["2 chats unpinned."]);
            expect(onDone).toHaveBeenCalledOnce();
        });

        it("leaves every chat pinned when the dialog is cancelled", async () => {
            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads(["t1", "t2"]);
            });

            fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
            await act(flush);

            expect(calls).toHaveLength(0);
        });

        it("tells the person how many could not be unpinned when only some were", async () => {
            unpinRefused.add("t2");
            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads(["t1", "t2", "t3"]);
            });

            fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
            await act(flush);

            expect(calls).toHaveLength(1);
            expect(errors).toStrictEqual(["2 chats unpinned. 1 could not be unpinned."]);
            expect(successes).toHaveLength(0);
        });

        it("says so when none could be unpinned", async () => {
            unpinRefused.add("t1");
            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads(["t1"]);
            });

            fireEvent.click(screen.getByRole("button", { name: "Unpin" }));
            await act(flush);

            expect(errors).toStrictEqual(["Failed to unpin chats"]);
        });

        it("opens no dialog for an empty batch", () => {
            render(<Confirmable />);

            act(() => {
                current().handleBulkUnpinThreads([]);
            });

            expect(screen.queryByRole("button", { name: "Unpin" })).toBeNull();
        });
    });

    it("archives at once by default, with no dialog", async () => {
        render(<Confirmable />);

        await act(async () => {
            current().updateThread("t1", "model-a", "archived");
            await flush();
        });

        expect(calls).toStrictEqual([{ args: { model: "model-a", status: "archived", threadId: "t1" }, fn: "updateThread" }]);
        expect(screen.queryByText("Archive this chat?")).toBeNull();
    });

    it("archives at once when the archive setting is saved as off", async () => {
        settings.value = { confirmBeforeArchiveChat: false };
        render(<Confirmable />);

        await act(async () => {
            current().updateThread("t1", "model-a", "archived");
            await flush();
        });

        expect(calls).toStrictEqual([{ args: { model: "model-a", status: "archived", threadId: "t1" }, fn: "updateThread" }]);
    });

    it("asks before archiving when the setting is on, and archives only once confirmed", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        render(<Confirmable />);

        act(() => {
            current().updateThread("t1", "model-a", "archived");
        });

        expect(screen.getByText("Archive this chat?")).toBeTruthy();
        expect(calls).toHaveLength(0);

        fireEvent.click(screen.getByRole("button", { name: "Archive" }));
        await act(flush);

        expect(calls).toStrictEqual([{ args: { model: "model-a", status: "archived", threadId: "t1" }, fn: "updateThread" }]);
    });

    it("moves focus to the New chat button after a confirmed archive from the sidebar, since the archived row is leaving", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        render(
            <>
                <div data-slot="sidebar">
                    <button type="button">Archive row</button>
                    <button data-new-thread="" type="button">
                        New chat
                    </button>
                </div>
                <Confirmable />
            </>,
        );

        screen.getByRole("button", { name: "Archive row" }).focus();
        act(() => {
            current().updateThread("t1", "model-a", "archived");
        });
        fireEvent.click(screen.getByRole("button", { name: "Archive" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" })));
    });

    it("leaves focus where it was after a confirmed archive asked from outside the sidebar, such as the shortcut or the palette", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        render(
            <>
                <div data-slot="sidebar">
                    <button data-new-thread="" type="button">
                        New chat
                    </button>
                </div>
                <button type="button">Chat composer</button>
                <Confirmable />
            </>,
        );

        screen.getByRole("button", { name: "Chat composer" }).focus();
        act(() => {
            current().updateThread("t1", "model-a", "archived");
        });
        fireEvent.click(screen.getByRole("button", { name: "Archive" }));
        await act(flush);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        expect(document.activeElement).not.toBe(screen.getByRole("button", { name: "New chat" }));
    });

    it("moves focus to the New chat button after a confirmed unpin from the sidebar, since the pinned row leaves its group", async () => {
        settings.value = { confirmBeforeUnpinChat: true };
        render(
            <>
                <div data-slot="sidebar">
                    <button type="button">Unpin row</button>
                    <button data-new-thread="" type="button">
                        New chat
                    </button>
                </div>
                <Confirmable />
            </>,
        );

        screen.getByRole("button", { name: "Unpin row" }).focus();
        act(() => {
            current().handleUnpinThread("t1");
        });
        fireEvent.click(screen.getByRole("button", { name: "Unpin" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this test asserts
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "New chat" })));
    });

    it("restores without asking even when the archive setting is on", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        render(<Confirmable />);

        await act(async () => {
            current().updateThread("t1", "model-a", "active");
            await flush();
        });

        expect(calls).toStrictEqual([{ args: { model: "model-a", status: "active", threadId: "t1" }, fn: "updateThread" }]);
        expect(screen.queryByText("Archive this chat?")).toBeNull();
    });

    it("calls the caller's onCancel when the archive confirmation is backed out of, and runs nothing", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        const onCancel = vi.fn();

        render(<Confirmable />);

        act(() => {
            current().updateThread("t1", "model-a", "archived", { onCancel });
        });
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(flush);

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(0);
    });

    it("calls the caller's onCancel when the unpin confirmation is backed out of", async () => {
        settings.value = { confirmBeforeUnpinChat: true };
        const onCancel = vi.fn();

        render(<Confirmable />);

        act(() => {
            current().handleUnpinThread("t1", { onCancel });
        });
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(flush);

        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(0);
    });

    it("does not call onCancel once the archive is confirmed", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        const onCancel = vi.fn();

        render(<Confirmable />);

        act(() => {
            current().updateThread("t1", "model-a", "archived", { onCancel });
        });
        fireEvent.click(screen.getByRole("button", { name: "Archive" }));
        await act(flush);

        expect(calls).toHaveLength(1);
        expect(onCancel).not.toHaveBeenCalled();
    });

    it("drops a pending archive once another chat is open, so confirming it does nothing", async () => {
        settings.value = { confirmBeforeArchiveChat: true };
        const view = render(<Confirmable />);

        act(() => {
            current().updateThread("t1", "model-a", "archived");
        });
        expect(screen.getByText("Archive this chat?")).toBeTruthy();

        openChat.id = "other";
        view.rerender(<Confirmable />);

        expect(screen.queryByText("Archive this chat?")).toBeNull();
        expect(calls).toHaveLength(0);
    });

    it("exposes delete as confirmed by default, for its callers to ask about", () => {
        render(<Confirmable />);

        expect(current().confirmBeforeDelete).toBe(true);
    });

    it("exposes delete as not confirmed once the setting is saved as off", () => {
        settings.value = { confirmBeforeDeleteChat: false };
        render(<Confirmable />);

        expect(current().confirmBeforeDelete).toBe(false);
    });
});

describe("useThreadHandlers deletes", () => {
    beforeEach(() => {
        deleteBranch.mockReset();
        deleteThreadMetadata.mockClear();
        removeOptimisticDeletion.mockClear();
        navigate.mockClear();
        undone.length = 0;
        successes.length = 0;
        errors.length = 0;
        bulk.refuse = false;
        bulk.deleted = undefined;
        bulk.busyRounds = [];
        calls.length = 0;
        forgetDeletedChats.mockClear();
    });

    it("reports a refused delete without a success toast", async () => {
        expect.assertions(2);

        deleteBranch.mockResolvedValue({ deletedIds: [], threadDeleted: false });

        const handlers = setup();

        await act(async () => {
            handlers.current.handleDeleteThread("root");
            await flush();
        });

        expect(successes).toHaveLength(0);
        expect(errors).toStrictEqual(["Failed to delete chats"]);
    });

    it("still offers Undo for the branches deleted when the thread was refused", async () => {
        expect.assertions(3);

        deleteBranch.mockResolvedValue({ deletedIds: ["child"], threadDeleted: false });

        const handlers = setup();

        await act(async () => {
            handlers.current.handleDeleteThread("root");
            await flush();
        });

        expect(successes).toHaveLength(0);

        render(<>{errors[0]}</>);

        expect(screen.getByText(PARTIAL_DELETE_TOAST)).toBeDefined();

        fireEvent.click(screen.getByRole("button", { name: "Undo" }));
        await act(flush);

        expect(undone).toStrictEqual(["child"]);
    });

    it("says the chat is still being worked on when its trash stayed refused after the waits", async () => {
        expect.assertions(2);

        deleteBranch.mockResolvedValue({ busy: true, deletedIds: [], threadDeleted: false });

        const handlers = setup();

        await act(async () => {
            handlers.current.handleDeleteThread("root");
            await flush();
        });

        expect(successes).toHaveLength(0);
        expect(errors).toStrictEqual(["This chat is still being worked on. Try again in a moment."]);
    });

    describe("a bulk delete while a model request is being sent for one of the chats", () => {
        afterEach(() => {
            vi.useRealTimers();
        });

        const deleteCalls = (): string[][] => calls.filter((call) => call.fn === "deleteThreads").map((call) => call.args.threadIds ?? []);

        it("asks again for that chat alone after a wait, and ends with the one message that exists today", async () => {
            expect.assertions(5);
            vi.useFakeTimers();
            bulk.busyRounds = [["b"], []];

            const handlers = setup();

            await act(async () => {
                void handlers.current.handleBulkDeleteThreads(["a", "b"]);
                await vi.advanceTimersByTimeAsync(30_000);
            });

            expect(deleteCalls()).toStrictEqual([["a", "b"], ["b"]]);
            expect(successes).toStrictEqual(["2 chats deleted."]);
            expect(errors).toHaveLength(0);
            expect(deleteThreadMetadata.mock.calls.map((call) => call[0])).toStrictEqual(["a", "b"]);
            expect(navigate).not.toHaveBeenCalled();
        });

        it("names how many are still being worked on once the waits are spent, and keeps their metadata", async () => {
            expect.assertions(4);
            vi.useFakeTimers();
            bulk.busyRounds = Array.from({ length: 20 }, () => ["b"]);

            const handlers = setup();

            await act(async () => {
                void handlers.current.handleBulkDeleteThreads(["a", "b"]);
                await vi.advanceTimersByTimeAsync(60_000);
            });

            expect(deleteCalls()).toHaveLength(8);
            expect(successes).toStrictEqual(["1 chat deleted."]);
            expect(errors).toStrictEqual(["1 chat is still being worked on. Try again in a moment."]);
            expect(deleteThreadMetadata.mock.calls.map((call) => call[0])).toStrictEqual(["a"]);
        });

        it("asks once when no chat is busy, and not again for a chat the server left out for another reason", async () => {
            expect.assertions(1);

            bulk.deleted = 1;

            const handlers = setup();

            await act(async () => {
                await handlers.current.handleBulkDeleteThreads(["a", "z"]);
                await flush();
            });

            expect(deleteCalls()).toHaveLength(1);
        });
    });

    it("keeps metadata, shows no success and stays put when a bulk delete is refused", async () => {
        expect.assertions(4);

        bulk.refuse = true;

        const handlers = setup();

        await act(async () => {
            await handlers.current.handleBulkDeleteThreads(["root", "other"]);
            await flush();
        });

        expect(deleteThreadMetadata).not.toHaveBeenCalled();
        expect(successes).toHaveLength(0);
        expect(errors).toStrictEqual(["Failed to delete chats"]);
        expect(navigate).not.toHaveBeenCalled();
    });

    it("lets the empty chat's message box take the focus after the chat on show was deleted, and only then", async () => {
        expect.assertions(2);

        // Ending a watch forgets what the tests before this one did.
        watchComposerAutofocus({ location: { pathname: "/chat/root" }, subscribe: () => () => {} } as unknown as RouterHistory)();

        const handlers = setup();

        render(<button type="button">New chat</button>);
        screen.getByRole("button", { name: "New chat" }).focus();

        await act(async () => {
            await handlers.current.handleBulkDeleteThreads(["other"]);
            await flush();
        });
        expect(mayComposerTakeFocus()).toBe(false);

        await act(async () => {
            await handlers.current.handleBulkDeleteThreads(["root"]);
            await flush();
        });
        expect(mayComposerTakeFocus()).toBe(true);
    });

    it("closes the deleted chats' tabs once every requested chat is gone", async () => {
        expect.assertions(1);

        const handlers = setup();

        await act(async () => {
            await handlers.current.handleBulkDeleteThreads(["other", "third"]);
            await flush();
        });

        expect(forgetDeletedChats).toHaveBeenCalledWith(["other", "third"]);
    });

    it("leaves the tabs alone when the server deleted fewer chats than asked, since it does not say which", async () => {
        expect.assertions(1);

        bulk.deleted = 1;

        const handlers = setup();

        await act(async () => {
            await handlers.current.handleBulkDeleteThreads(["other", "third"]);
            await flush();
        });

        expect(forgetDeletedChats).not.toHaveBeenCalled();
    });
});
