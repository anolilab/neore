// @vitest-environment jsdom

/**
 * The control and its dialog together, with the real dialog: a restore that succeeds moves the checkpoint to `restored`, which
 * ends the offer. The button goes, but the open dialog stays so the result it was waiting for is read, and it leaves with Close.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
vi.mock("@neore/ui/components/ai-elements/message", () => {
    return {
        MessageAction: ({ label, onClick }: { label: string; onClick: () => void }) => (
            <button aria-label={label} onClick={onClick} type="button">
                {label}
            </button>
        ),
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

const { default: RestoreFilesAction } = await import("./restore-files-action");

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
                <RestoreFilesAction messageId="m1" />
            </QueryClientProvider>,
        );

        await user.click(await screen.findByRole("button", { name: "Restore files to before this turn" }));
        await user.click(await screen.findByRole("button", { name: "Restore files" }));

        // The checkpoint is `restored` now: the control is gone, and the dialog is still there with the result.
        expect(await screen.findByText("Files restored to before this message")).toBeTruthy();
        await waitFor(() => expect(screen.queryByRole("button", { name: "Restore files to before this turn" })).toBeNull());
        expect(screen.getByRole("dialog")).toBeTruthy();

        // The dialog has its own corner Close; the footer one is the last.
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(screen.queryByRole("button", { name: "Restore files to before this turn" })).toBeNull();
    });
});
