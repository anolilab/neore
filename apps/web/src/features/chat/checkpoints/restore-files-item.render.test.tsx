// @vitest-environment jsdom

/**
 * The control and the divider are shown only when the runner reports file rollback AND the message has a ready checkpoint.
 * Without the capability, on a thread that is not host-run, with no checkpoint, or with one that is expired, already restored
 * or not restorable here, nothing is rendered, and nothing is asked of the backend unless both the thread and the capability allow it.
 */
import { DropdownMenu, DropdownMenuContent } from "@neore/ui/components/dropdown-menu";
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
const { default: RestoreFilesItem } = await import("./restore-files-item");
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

const shown: { client?: QueryClient } = {};

const renderWith = (node: React.ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    shown.client = client;

    return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};

/** The entry as the message's menu shows it. */
const InMenu = ({ children }: { children: React.ReactNode }) => (
    <DropdownMenu open>
        <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
);

/** A query that was wrongly enabled has started with the render: this waits until it has answered. */
const settled = async () => {
    await waitFor(() => expect(shown.client?.isFetching()).toBe(0));
};

const CONTROL = "Restore files to before this turn";

const onOpen = vi.fn();

beforeEach(() => {
    onOpen.mockClear();
    harness.capability = { degradation: "none", supported: true };
    harness.checkpoints = [listed()];
    harness.listCalls = 0;
    harness.runner = "host";
    harness.threadId = "th1";
});

describe("RestoreFilesItem", () => {
    it("is offered for a ready, restorable checkpoint when the runner reports file rollback", async () => {
        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        expect(await screen.findByRole("menuitem", { name: CONTROL })).toBeTruthy();
    });

    it("asks for the dialog on click", async () => {
        const user = userEvent.setup();

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );
        await user.click(await screen.findByRole("menuitem", { name: CONTROL }));

        expect(onOpen).toHaveBeenCalledOnce();
    });

    it("is not offered without the file rollback capability, and the list is never asked for", async () => {
        harness.capability = { reason: "not_offered", supported: false };

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        await settled();

        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered when the report says nothing about it", async () => {
        harness.capability = undefined;

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        await settled();

        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered on a thread that is not host-run, and the list is never asked for", async () => {
        harness.runner = "cloud";

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        await settled();

        expect(screen.queryByRole("menuitem")).toBeNull();
        expect(harness.listCalls).toBe(0);
    });

    it("is not offered for a message with no checkpoint", async () => {
        harness.checkpoints = [listed({ messageId: "other" })];

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        await waitFor(() => expect(harness.listCalls).toBe(1));

        expect(screen.queryByRole("menuitem")).toBeNull();
    });

    it.each([
        ["expired", { state: "expired" }],
        ["already restored", { state: "restored" }],
        ["not restorable here", { restorable: false }],
    ] as const)("is not offered for a checkpoint that is %s", async (_label, overrides) => {
        harness.checkpoints = [listed(overrides as Partial<ListedCheckpoint>)];

        renderWith(
            <InMenu>
                <RestoreFilesItem messageId="m1" onOpen={onOpen} />
            </InMenu>,
        );

        await waitFor(() => expect(harness.listCalls).toBe(1));

        expect(screen.queryByRole("menuitem")).toBeNull();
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
