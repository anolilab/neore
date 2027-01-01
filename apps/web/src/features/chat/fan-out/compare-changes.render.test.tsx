/** "Compare changes": what is read and when, and what is said where something is missing. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CompareChanges } from "./compare-changes";

const state = vi.hoisted(() => {
    return { changes: vi.fn(), live: [] as unknown[], patch: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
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
                            queryOptions: (_args: unknown, options: unknown) => {
                                state.live.push(options);

                                return { queryFn: state.changes, queryKey: ["changes"], retry: false };
                            },
                        },
                    },
                },
                chat: {
                    agent_patch: {
                        getAgentPatch: {
                            queryOptions: (args: unknown, options: unknown) => {
                                state.live.push(options);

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
const READ = /^Read at .+\.$/u;
const READ_AT_WORK = /^Read at .+\. An agent still works, so there may be more by now\.$/u;
const PATCH = "--- a/one.ts\n+++ b/one.ts\n@@ -1 +1 @@\n-one\n+two\n";
const FILE = { added: 1, path: "one.ts", removed: 1 };
const ONE = { agentLabel: "Claude", threadId: "claude", turns: [{ files: [FILE], hasPatch: true, messageId: "m1" }] };

const open = async (isWorking = false) => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <CompareChanges isWorking={isWorking} threadId="claude" />
        </QueryClientProvider>,
    );

    const user = userEvent.setup();

    // Nothing is read before it is asked for: the rows hold whole patches.
    expect(state.changes).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Compare changes" }));

    return user;
};

const standing = () => screen.getByRole("status").textContent;

beforeEach(() => {
    vi.resetAllMocks();
    state.live.length = 0;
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

        await waitFor(() => expect(standing()).toBe("The changes could not be loaded. Try again in a moment."));
    });

    it("is read once and not followed, anew each time it is opened, and says when when an agent still works", async () => {
        state.changes.mockResolvedValue([ONE]);

        const user = await open(true);

        await waitFor(() => expect(standing()).toMatch(READ_AT_WORK));
        expect(state.changes).toHaveBeenCalledOnce();

        await user.click(screen.getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await user.click(screen.getByRole("button", { name: "Compare changes" }));
        await user.click(await screen.findByRole("button", { name: "one.ts" }));
        expect(state.changes).toHaveBeenCalledTimes(2);
        expect(new Set(state.live.map((options) => JSON.stringify(options)))).toEqual(new Set(['{"live":false}']));
    });

    it("keeps the file open over a refresh, also one that fails, reads no diff twice, and says how it went", async () => {
        state.changes.mockResolvedValue([ONE]);
        state.patch.mockResolvedValue({ patch: PATCH });

        const user = await open();
        const refresh = screen.getByRole("button", { name: "Refresh" });

        await user.click(await screen.findByRole("button", { name: "one.ts" }));
        await screen.findByTestId("diff");

        let answer = (_chats: unknown): void => {};

        state.changes.mockReturnValueOnce(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        await user.click(refresh);
        expect(standing()).toBe("Loading the changes…");
        expect(refresh.getAttribute("aria-disabled")).toBe("true");
        await user.click(refresh);
        expect(state.changes).toHaveBeenCalledTimes(2);

        answer([{ ...ONE, turns: [...ONE.turns, { files: [FILE], hasPatch: true, messageId: "m2" }] }]);
        expect(await screen.findByRole("button", { name: "Change 2 of 2" })).toBeTruthy();
        expect(standing()).toMatch(READ);
        await waitFor(() => expect(state.patch.mock.calls.map(([{ messageId }]) => messageId as string)).toEqual(["m1", "m2"]));

        state.changes.mockRejectedValueOnce(new Error("offline"));
        await user.click(refresh);
        await waitFor(() => expect(standing()).toBe("The changes could not be loaded. Try again in a moment."));
        expect(screen.getAllByTestId("diff")).toHaveLength(2);
        expect(state.patch).toHaveBeenCalledTimes(2);
    });

    it("reads the latest three diffs of a file that many turns wrote, and an earlier one when it is opened", async () => {
        const turns = Array.from({ length: 30 }, (_unused, index) => {
            return { files: [FILE], hasPatch: true, messageId: `m${String(index + 1)}` };
        });

        state.changes.mockResolvedValue([{ ...ONE, turns }]);
        state.patch.mockResolvedValue({ patch: PATCH });

        const user = await open();
        const asked = () => state.patch.mock.calls.map(([{ messageId }]) => messageId as string);

        await user.click(await screen.findByRole("button", { name: "one.ts" }));
        await waitFor(() => expect(screen.getAllByTestId("diff")).toHaveLength(3));
        expect(asked()).toEqual(["m28", "m29", "m30"]);

        await user.click(screen.getByRole("button", { name: "Change 1 of 30" }));
        await waitFor(() => expect(screen.getAllByTestId("diff")).toHaveLength(4));
        expect(asked()).toEqual(["m28", "m29", "m30", "m1"]);
    });

    it("spells out what a path hides, in what is read out as in what is seen", async () => {
        const path = "src/\u{202E}txt.exe\u{200B}.ts";

        state.changes.mockResolvedValue([{ ...ONE, turns: [{ files: [{ ...FILE, path }], hasPatch: true, messageId: "m1" }] }]);
        await open();

        const button = await screen.findByRole("button", { name: "src/⟨U+202E⟩txt.exe⟨U+200B⟩.ts" });

        expect(button.textContent).toBe("src/⟨U+202E⟩txt.exe⟨U+200B⟩.ts");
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
