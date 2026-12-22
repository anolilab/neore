// @vitest-environment jsdom

/**
 * The control and the divider are shown only when the runner reports file rollback AND the message has a ready checkpoint.
 * Without the capability, on a thread that is not host-run, with no checkpoint, or with one that is expired, already restored
 * or not restorable here, nothing is rendered, and nothing is asked of the backend unless both the thread and the capability allow it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ListedCheckpoint } from "./restore-plan";

const harness = vi.hoisted(() => {
    return {
        capability: { degradation: "none", supported: true } as unknown,
        checkpoints: [] as unknown[],
        listCalls: 0,
        runner: "host" as string,
        threadId: "th1" as string | undefined,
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
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { runner: harness.runner }, threadId: harness.threadId };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return {
        default: () => {
            return { groups: { checkpoints: { fileRollback: harness.capability } }, reportedAt: 1, version: 1 };
        },
    };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");

    return {
        useCRPC: () => {
            return {
                acp: {
                    checkpoints: {
                        listHostCheckpoints: {
                            queryOptions: (args: unknown) => {
                                if (args === skipToken) {
                                    return { queryFn: skipToken, queryKey: ["listHostCheckpoints", "skip"] };
                                }

                                return {
                                    queryFn: async () => {
                                        harness.listCalls += 1;

                                        return { capable: true, checkpoints: harness.checkpoints };
                                    },
                                    queryKey: ["listHostCheckpoints", args],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("./restore-files-dialog", () => {
    return {
        default: ({ open }: { open: boolean }) => (open ? <div role="dialog" /> : null),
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

const { default: RestoreFilesAction } = await import("./restore-files-action");
const { default: RestoreDivider } = await import("./restore-divider");

const listed = (overrides: Partial<ListedCheckpoint> = {}): ListedCheckpoint => {
    return {
        before: { fileCount: 2, status: "recorded" },
        canEdit: true,
        capturedAt: 1,
        messageId: "m1",
        restorable: true,
        state: "ready",
        turnId: "t1",
        ...overrides,
    };
};

const renderWith = (node: React.ReactNode) =>
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{node}</QueryClientProvider>);

/** Long enough for a query that was wrongly enabled to have answered. */
const settled = async () => {
    await new Promise((resolve) => {
        setTimeout(resolve, 30);
    });
};

const CONTROL = "Restore files to before this turn";

beforeEach(() => {
    harness.capability = { degradation: "none", supported: true };
    harness.checkpoints = [listed()];
    harness.listCalls = 0;
    harness.runner = "host";
    harness.threadId = "th1";
});

describe("RestoreFilesAction", () => {
    it("is offered for a ready, restorable checkpoint when the runner reports file rollback", async () => {
        renderWith(<RestoreFilesAction messageId="m1" />);

        expect(await screen.findByRole("button", { name: CONTROL })).toBeTruthy();
    });

    it("opens the dialog on click", async () => {
        const user = userEvent.setup();

        renderWith(<RestoreFilesAction messageId="m1" />);
        await user.click(await screen.findByRole("button", { name: CONTROL }));

        expect(screen.getByRole("dialog")).toBeTruthy();
    });

    it("is not offered without the file rollback capability, and the list is never asked for", async () => {
        harness.capability = { reason: "not_offered", supported: false };

        renderWith(<RestoreFilesAction messageId="m1" />);

        await settled();

        expect(screen.queryByRole("button")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered when the report says nothing about it", async () => {
        harness.capability = undefined;

        renderWith(<RestoreFilesAction messageId="m1" />);

        await settled();

        expect(screen.queryByRole("button")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered on a thread that is not host-run, and the list is never asked for", async () => {
        harness.runner = "cloud";

        renderWith(<RestoreFilesAction messageId="m1" />);

        await settled();

        expect(screen.queryByRole("button")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered for a message with no checkpoint", async () => {
        harness.checkpoints = [listed({ messageId: "other" })];

        renderWith(<RestoreFilesAction messageId="m1" />);

        await waitFor(() => expect(harness.listCalls).toBe(1));

        expect(screen.queryByRole("button")).toBeNull();
    });

    it.each([
        ["expired", { state: "expired" }],
        ["already restored", { state: "restored" }],
        ["not restorable here", { restorable: false }],
    ] as const)("is not offered for a checkpoint that is %s", async (_label, overrides) => {
        harness.checkpoints = [listed(overrides as Partial<ListedCheckpoint>)];

        renderWith(<RestoreFilesAction messageId="m1" />);

        await waitFor(() => expect(harness.listCalls).toBe(1));

        expect(screen.queryByRole("button")).toBeNull();
    });
});

describe("RestoreDivider", () => {
    it("marks where files were restored, with the counts", async () => {
        harness.checkpoints = [listed({ lastRestore: { at: 9, counts: { restored: 3, skipped: 1 }, phrase: "partly_restored" }, state: "restored" })];

        renderWith(<RestoreDivider messageId="m1" />);

        const separator = await screen.findByRole("separator");

        expect(separator.getAttribute("aria-label")).toBe("Files partly restored to before this message · 3 files restored, 1 file skipped");
    });

    it("marks a full restore", async () => {
        harness.checkpoints = [listed({ lastRestore: { at: 9, counts: { restored: 1, skipped: 0 }, phrase: "restored" }, state: "restored" })];

        renderWith(<RestoreDivider messageId="m1" />);

        const separator = await screen.findByRole("separator");

        expect(separator.getAttribute("aria-label")).toBe("Files restored to before this message · 1 file restored");
    });

    it.each(["folder_changed", "interrupted", "session_running", "failed"] as const)("leaves no divider for a restore that ended %s", async (phrase) => {
        harness.checkpoints = [listed({ lastRestore: { at: 9, phrase } })];

        renderWith(<RestoreDivider messageId="m1" />);

        await waitFor(() => expect(harness.listCalls).toBe(1));

        expect(screen.queryByRole("separator")).toBeNull();
    });

    it("leaves none without the capability or on a thread that is not host-run", async () => {
        harness.checkpoints = [listed({ lastRestore: { at: 9, counts: { restored: 1, skipped: 0 }, phrase: "restored" }, state: "restored" })];
        harness.capability = { reason: "unknown", supported: false };

        const view = renderWith(<RestoreDivider messageId="m1" />);

        await settled();
        expect(screen.queryByRole("separator")).toBeNull();
        view.unmount();

        harness.capability = { degradation: "none", supported: true };
        harness.runner = "cloud";

        renderWith(<RestoreDivider messageId="m1" />);

        await settled();
        expect(screen.queryByRole("separator")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });
});
