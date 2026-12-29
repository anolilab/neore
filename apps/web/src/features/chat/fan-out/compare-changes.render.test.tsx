/** "Compare changes" where something is missing: nothing recorded, a list or a diff that does not load, a diff that leaves the file out. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompareChanges } from "./compare-changes";

const state = vi.hoisted(() => {
    return { changes: vi.fn(), patch: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children: ReactNode }) => <a href="/chat">{children}</a> };
});
vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return { useOpenChatLinkProps: () => () => null };
});
vi.mock("@/features/chat/thread/host-diff-viewer", () => {
    return { default: ({ patch }: { patch: string }) => <pre data-testid="diff">{patch}</pre> };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    run_changes: {
                        getRunChanges: {
                            queryOptions: () => {
                                return { queryFn: state.changes, queryKey: ["changes"], retry: false };
                            },
                        },
                    },
                },
                chat: {
                    agent_patch: {
                        getAgentPatch: {
                            queryOptions: (args: unknown) => {
                                return { queryFn: async () => await state.patch(args), queryKey: ["patch", args], retry: false };
                            },
                        },
                    },
                },
            };
        },
    };
});

const NOT_LISTED = /Files it changed through a shell command are not listed/u;
const PATCH = "--- a/one.ts\n+++ b/one.ts\n@@ -1 +1 @@\n-one\n+two\n";
const FILE = { added: 1, path: "one.ts", removed: 1 };
const ONE = { agentLabel: "Claude", threadId: "claude", turns: [{ files: [FILE], hasPatch: true, messageId: "m1" }] };

const open = async () => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <CompareChanges threadId="claude" />
        </QueryClientProvider>,
    );

    const user = userEvent.setup();

    // Nothing is read before it is asked for: the rows hold whole patches.
    expect(state.changes).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Compare changes" }));

    return user;
};

beforeEach(() => {
    vi.clearAllMocks();
});

describe(CompareChanges, () => {
    it("says that nothing is recorded yet, and still what is never listed", async () => {
        state.changes.mockResolvedValue([{ ...ONE, turns: [] }]);
        await open();

        expect(await screen.findByText("None of them recorded a change yet.")).toBeTruthy();
        expect(screen.getByText(NOT_LISTED)).toBeTruthy();
    });

    it("says when the changes do not load", async () => {
        state.changes.mockRejectedValue(new Error("offline"));
        await open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("The changes could not be loaded. Try again in a moment.");
    });

    it("loads a diff only for the file that is opened, and again when that failed", async () => {
        state.changes.mockResolvedValue([ONE]);
        state.patch.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ patch: PATCH });

        const user = await open();

        await user.click(await screen.findByRole("button", { name: "one.ts" }));
        expect(state.patch).toHaveBeenCalledExactlyOnceWith({ messageId: "m1", threadId: "claude" });
        await user.click(await screen.findByRole("button", { name: "Try again" }));

        const diff = await screen.findByTestId("diff");

        expect(diff.textContent).toBe(PATCH);
    });

    it.each([{}, { patch: PATCH.replaceAll("one.ts", "other.ts") }])("says when a turn's diff does not hold the file (%o)", async (answer) => {
        state.changes.mockResolvedValue([ONE]);
        state.patch.mockResolvedValue(answer);

        const user = await open();

        await user.click(await screen.findByRole("button", { name: "one.ts" }));
        expect(await screen.findByText("The diff of this turn was too large to keep.")).toBeTruthy();
    });
});
