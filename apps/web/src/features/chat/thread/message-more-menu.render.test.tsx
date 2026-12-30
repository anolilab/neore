// @vitest-environment jsdom

/**
 * The menu under a message with what its entries open: that is drawn beside the menu, so it is still there when the menu has gone. The restore
 * runs with its real dialog: one that succeeds ends the offer, and the open dialog stays until its result was read.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import type { UIMessage } from "@/lib/agent";
import { showError } from "@/lib/toast";

const TOKEN = "d".repeat(64);

const harness = vi.hoisted(() => {
    return {
        client: undefined as unknown as { invalidateQueries: (filter: { queryKey: unknown[] }) => Promise<void> },
        reads: {} as Record<string, unknown>,
        state: "ready" as "ready" | "restored",
        createPin: vi.fn(async (): Promise<unknown> => null),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values), message: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});
vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: ({ error }: { error: Error }) => error.message };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { runner: "host" }, threadId: "0193c1b2-7d1e-7a3c-9f00-000000000001" };
        },
        useChatThreadIdentity: () => {
            return { model: "text-model", threadId: "0193c1b2-7d1e-7a3c-9f00-000000000001" };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return {
        default: () => {
            return { groups: { checkpoints: { fileRollback: { degradation: "none", supported: true } } }, reportedAt: 1, version: 1 };
        },
    };
});
const createBranch = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("@/features/chat/core/hooks/use-thread-manager", () => {
    return {
        useThreadManager: () => {
            return { createBranch };
        },
    };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [{ enabled: true, id: "text-model", mode: "text" }] };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: false };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showSuccess: vi.fn(), showWarning: vi.fn() };
});

// Entries with tests of their own, or nothing to open.
for (const path of [
    "@/features/chat/forward/select-messages-item",
    "@/features/chat/translation/translate-item",
    "@/features/evals/components/save-eval-case-dialog",
    "./copy-prompt-link-item",
    "./generation-dialog",
    "./memory-usage-popover",
    "./restore-to-input-item",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const mutation = (run: (args: Record<string, unknown>) => Promise<unknown>) => {
        return {
            mutationOptions: () => {
                return { mutationFn: run };
            },
        };
    };

    const crpc = {
        chat: { pins: { functions: { createPin: mutation(harness.createPin) } } },
        acp: {
            checkpoints: {
                acknowledgeRestorePlan: mutation(async () => null),
                applyHostRestore: mutation(async () => {
                    // The backend moves the checkpoint to `restored` as the apply is accepted; the live list pushes the change.
                    harness.state = "restored";
                    await harness.client.invalidateQueries({ queryKey: ["listHostCheckpoints"] });

                    return { callId: "apply-1", sent: true };
                }),
                getRestorePlan: {
                    queryKey: (args: unknown) => ["getRestorePlan", args],
                    queryOptions: (args: unknown) => {
                        if (args === skipToken) {
                            return { queryFn: skipToken, queryKey: ["getRestorePlan", "skip"] };
                        }

                        const { callId } = args as { callId: string };

                        return { queryFn: async () => harness.reads[callId] ?? { state: "running" }, queryKey: ["getRestorePlan", args] };
                    },
                },
                listHostCheckpoints: {
                    queryOptions: (args: unknown) => {
                        if (args === skipToken) {
                            return { queryFn: skipToken, queryKey: ["listHostCheckpoints", "skip"] };
                        }

                        return {
                            queryFn: async () => {
                                return {
                                    capable: true,
                                    checkpoints: [
                                        {
                                            before: { fileCount: 2, status: "recorded" },
                                            canEdit: true,
                                            capturedAt: 1,
                                            messageId: "m1",
                                            restorable: true,
                                            state: harness.state,
                                            turnId: "t1",
                                        },
                                    ],
                                };
                            },
                            queryKey: ["listHostCheckpoints", args],
                        };
                    },
                },
                planHostRestore: mutation(async () => {
                    return { callId: "plan-1", sent: true };
                }),
            },
        },
    };

    return { useCRPC: () => crpc };
});

const { default: MessageMoreMenu } = await import("./message-more-menu");

const message = (role: "assistant" | "user"): UIMessage =>
    ({ id: "m1", key: "m1", order: 1, parts: [{ text: "Hello", type: "text" }], role, status: "success", text: "Hello" }) as unknown as UIMessage;

const renderMenu = (role: "assistant" | "user") => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    harness.client = client;
    render(
        <QueryClientProvider client={client}>
            <MessageMoreMenu message={message(role)} messageIndex={3} onCopyPlain={() => {}} />
        </QueryClientProvider>,
    );
};

const openMenu = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByRole("button", { name: "Message actions" }));
    await screen.findByRole("menu");
};

beforeEach(() => {
    useUIStateStore.getState().setUserPreferences({ quickEntries: undefined });
    harness.reads = {};
    harness.state = "ready";
    vi.stubGlobal("matchMedia", (query: string) => {
        return { addEventListener: vi.fn(), addListener: vi.fn(), matches: false, media: query, removeEventListener: vi.fn(), removeListener: vi.fn() };
    });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("MessageMoreMenu", () => {
    it("keeps the open dialog, and reads the result, when the restore ends the offer", async () => {
        harness.reads["plan-1"] = { paths: [{ conflict: false, edited: false, op: "restore", path: "src/a.ts" }], state: "planned", token: TOKEN };
        harness.reads["apply-1"] = { counts: { restored: 1, skipped: 0 }, phrase: "restored", state: "done" };

        const user = userEvent.setup();

        renderMenu("user");
        await openMenu(user);
        await user.click(await screen.findByRole("menuitem", { name: "Restore files to before this turn" }));
        await user.click(await screen.findByRole("button", { name: "Restore files" }));

        // The checkpoint is `restored` now, and the dialog is still there with the result.
        expect(await screen.findByText("Files restored to before this message")).toBeTruthy();
        expect(screen.getByRole("dialog")).toBeTruthy();

        // The dialog has its own corner Close; the footer one is the last.
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        // Nothing is offered any more.
        await openMenu(user);
        await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Restore files to before this turn" })).toBeNull());
    });

    it("opens what an entry asks for after the menu has gone, and closes it when that is done", async () => {
        const user = userEvent.setup();

        renderMenu("assistant");
        await openMenu(user);
        await user.click(screen.getByRole("menuitem", { name: "Fork conversation" }));

        const dialog = await screen.findByRole("dialog");

        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

        await user.type(within(dialog).getByRole("textbox"), "Another way{Enter}");

        await waitFor(() => expect(createBranch).toHaveBeenCalledWith("0193c1b2-7d1e-7a3c-9f00-000000000001", 3, "Another way", "m1"));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("offers a prompt and a reply what fits each", async () => {
        const user = userEvent.setup();

        renderMenu("user");
        await openMenu(user);

        expect(screen.getByRole("menuitem", { name: "Copy as plain text" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Fork conversation" })).toBeNull();
        expect(screen.queryByRole("menuitem", { name: "Save as eval case" })).toBeNull();
    });

    it("moves what the person picks out of the menu and under the message, for that kind of message only", async () => {
        const user = userEvent.setup();

        renderMenu("assistant");
        await openMenu(user);
        await user.click(screen.getByRole("menuitem", { name: "Choose quick buttons…" }));

        const dialog = await screen.findByRole("dialog");

        await user.click(within(dialog).getByRole("checkbox", { name: "Pin message" }));

        expect(useUIStateStore.getState().preferences.quickEntries).toStrictEqual({ reply: ["pin"] });

        await user.click(within(dialog).getByRole("button", { name: "Done" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        expect(screen.getByRole("button", { name: "Pin message" })).toBeTruthy();

        await openMenu(user);

        expect(screen.queryByRole("menuitem", { name: "Pin message" })).toBeNull();
        expect(screen.getByRole("menuitem", { name: "Fork conversation" })).toBeTruthy();
    });

    it("takes four at most, and leaves out what it does not know", async () => {
        const user = userEvent.setup();

        useUIStateStore.getState().setUserPreferences({ quickEntries: { reply: ["pin", "gone-since", "fork", "copyPlain", "download"] } });
        renderMenu("assistant");

        expect(screen.getAllByRole("button").map((button) => button.textContent || button.getAttribute("aria-label"))).toStrictEqual([
            "Copy as plain text",
            "Download as Markdown",
            "Pin message",
            "Fork conversation",
            "Message actions",
        ]);

        await openMenu(user);
        await user.click(screen.getByRole("menuitem", { name: "Choose quick buttons…" }));

        const dialog = await screen.findByRole("dialog");

        expect(within(dialog).getByRole("checkbox", { name: "Translate" }).getAttribute("aria-disabled")).toBe("true");

        // Taking one away makes room again.
        await user.click(within(dialog).getByRole("checkbox", { name: "Fork conversation" }));

        expect(within(dialog).getByRole("checkbox", { name: "Translate" }).getAttribute("aria-disabled")).not.toBe("true");
    });

    it("shows the pins, or what went wrong, once a pin from the menu has answered, with the menu long gone", async () => {
        const user = userEvent.setup();
        let answer: (value: unknown) => void = () => {};

        harness.createPin.mockImplementationOnce(
            async () =>
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
                await new Promise((resolve) => {
                    answer = resolve;
                }),
        );
        useChatUIStore.getState().setActiveRightSidebarTab("summary");
        renderMenu("assistant");
        await openMenu(user);
        await user.click(screen.getByRole("menuitem", { name: "Pin message" }));
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        answer(null);

        await waitFor(() => expect(useChatUIStore.getState().activeRightSidebarTab).toBe("pins"));

        harness.createPin.mockRejectedValueOnce(new Error("no more pins"));
        await openMenu(user);
        await user.click(screen.getByRole("menuitem", { name: "Pin message" }));

        await waitFor(() => expect(showError).toHaveBeenCalledOnce());
    });
});
