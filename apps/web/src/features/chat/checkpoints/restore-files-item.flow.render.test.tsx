// @vitest-environment jsdom

/**
 * The control and its dialog together, with the real dialog: a restore that succeeds moves the checkpoint to `restored`, which
 * ends the offer. The button goes, but the open dialog stays so the result it was waiting for is read, and it leaves with Close.
 */
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "d".repeat(64);

const harness = vi.hoisted(() => {
    return {
        client: undefined as unknown as { invalidateQueries: (filter: { queryKey: unknown[] }) => Promise<void> },
        reads: {} as Record<string, unknown>,
        state: "ready" as "ready" | "restored",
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
            return { thread: { runner: "host" }, threadId: "th1" };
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

const { default: RestoreFilesItem } = await import("./restore-files-item");
const { default: RestoreFilesDialog } = await import("./restore-files-dialog");

/** The entry in the message's menu, with the dialog beside it as the menu draws it (`message-more-menu.tsx`). */
const Control = () => {
    const [isOpen, setIsOpen] = useState(false);

    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger>More actions</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <RestoreFilesItem messageId="m1" onOpen={() => setIsOpen(true)} />
                </DropdownMenuContent>
            </DropdownMenu>
            <RestoreFilesDialog messageId="m1" onOpenChange={setIsOpen} open={isOpen} threadId="th1" />
        </>
    );
};

beforeEach(() => {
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

describe("the restore control with its dialog", () => {
    it("keeps the open dialog, and reads the result, when the restore ends the offer", async () => {
        harness.reads["plan-1"] = { paths: [{ conflict: false, edited: false, op: "restore", path: "src/a.ts" }], state: "planned", token: TOKEN };
        harness.reads["apply-1"] = { counts: { restored: 1, skipped: 0 }, phrase: "restored", state: "done" };

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const user = userEvent.setup();

        harness.client = client;
        render(
            <QueryClientProvider client={client}>
                <Control />
            </QueryClientProvider>,
        );

        await user.click(screen.getByRole("button", { name: "More actions" }));
        await user.click(await screen.findByRole("menuitem", { name: "Restore files to before this turn" }));
        await user.click(await screen.findByRole("button", { name: "Restore files" }));

        // The checkpoint is `restored` now, and the dialog is still there with the result.
        expect(await screen.findByText("Files restored to before this message")).toBeTruthy();
        expect(screen.getByRole("dialog")).toBeTruthy();

        // The dialog has its own corner Close; the footer one is the last.
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        // Nothing is offered any more.
        await user.click(screen.getByRole("button", { name: "More actions" }));
        await screen.findByRole("menu");
        await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
    });
});
