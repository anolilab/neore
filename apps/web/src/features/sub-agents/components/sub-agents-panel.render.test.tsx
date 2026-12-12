/**
 * The sub-agents panel: it lists the runs a thread started, nested runs under their parent, opens a run's thread, and stops
 * only a run that is still going. It stays out of the way when the thread has no runs.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PanelRun } from "@/features/sub-agents/lib/panel-rows";

import SubAgentsPanel from "./sub-agents-panel";

const PANEL_TOGGLE = /Sub-agents/u;

const { harness } = vi.hoisted(() => {
    return { harness: { cancel: vi.fn(), openChat: vi.fn(), reads: 0, runs: [] as unknown[] } };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { other: string }) => forms.other.split("#").join(String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, onClick }: { children: ReactNode; onClick?: (event: unknown) => void }) =>
            createElement("a", { href: "#", onClick: (event: unknown) => onClick?.(event) }, children),
    };
});

vi.mock("@/features/chat/split/use-open-chat", () => {
    return { useOpenChatClick: () => harness.openChat };
});

vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                sub_agents: {
                    functions: {
                        cancelRun: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: (input: unknown) => harness.cancel(input) };
                            },
                        },
                        listThreadSubAgentRuns: {
                            queryOptions: () => {
                                return {
                                    queryFn: () => {
                                        harness.reads += 1;

                                        return harness.runs;
                                    },
                                    queryKey: ["listThreadSubAgentRuns"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const run = (overrides: Partial<PanelRun> & { runId: string }): PanelRun => {
    return { childThreadId: null, createdAt: 1, depth: 1, name: overrides.runId, parentThreadId: "lead-1", state: "running", ...overrides };
};

const mount = (runs: PanelRun[]) => {
    harness.runs = runs;
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return { queryClient, ...render(createElement(QueryClientProvider, { client: queryClient }, createElement(SubAgentsPanel, { threadId: "lead-1" }))) };
};

describe("sub-agents panel", () => {
    beforeEach(() => {
        harness.cancel.mockReset();
        harness.cancel.mockResolvedValue({ cancelled: true });
        harness.openChat.mockReset();
        harness.reads = 0;
    });

    it("renders nothing when the thread has no runs", async () => {
        const { container, queryClient } = mount([]);

        // The list has been read, so an empty page is the answer and not a read still in flight.
        await vi.waitFor(() => expect(queryClient.getQueryState(["listThreadSubAgentRuns"])?.status).toBe("success"));

        expect(container.textContent).toBe("");
    });

    it("lists the runs with their state, the nested run under its parent, and the active count", async () => {
        mount([
            run({ childThreadId: "child-1", name: "Read the docs", runId: "r1" }),
            run({ createdAt: 2, depth: 2, name: "Check the API", parentThreadId: "child-1", runId: "r2", state: "awaiting" }),
            run({ createdAt: 0, name: "Old job", runId: "r3", state: "succeeded" }),
        ]);

        expect(await screen.findByText("Read the docs")).toBeTruthy();
        expect(screen.getByText("Check the API")).toBeTruthy();
        expect(screen.getByText("Waiting for your approval")).toBeTruthy();
        expect(screen.getByText("Done")).toBeTruthy();
        // The visible count, and the same text in the status region assistive technology announces.
        expect(screen.getAllByText("2 active")).toHaveLength(2);
        expect(screen.getByRole("status").textContent).toBe("2 active");
        // The count is what the toggle is described by, so it is read when the toggle is focused.
        expect(screen.getByRole("button", { name: PANEL_TOGGLE }).getAttribute("aria-describedby")).toBe(screen.getByRole("status").id);

        // The nested run is in a list inside its parent's item, so assistive technology hears whose run it is.
        const parent = screen.getAllByRole("listitem")[0]!;

        expect(within(parent).getByText("Read the docs")).toBeTruthy();
        expect(within(parent).getByText("Check the API")).toBeTruthy();
        expect(within(parent).getAllByRole("list")).toHaveLength(1);
    });

    it("stops a live run, and offers no Stop on a finished one", async () => {
        mount([run({ name: "Live", runId: "live" }), run({ createdAt: 0, name: "Finished", runId: "done", state: "failed" })]);

        fireEvent.click(await screen.findByRole("button", { name: "Stop Live" }));

        await vi.waitFor(() => expect(harness.cancel).toHaveBeenCalledWith({ runId: "live" }));
        expect(screen.queryByRole("button", { name: "Stop Finished" })).toBeNull();
    });

    it("shows the run as stopped once a Stop settles, and moves focus off the Stop button that goes", async () => {
        let finishStop = () => {};
        const live = run({ childThreadId: "child-1", name: "Live", runId: "live" });

        harness.cancel.mockReturnValue(
            new Promise<void>((resolve) => {
                finishStop = () => {
                    // The next read of the list answers with the cancelled run, with no live update pushed.
                    harness.runs = [{ ...live, state: "cancelled" }];
                    resolve();
                };
            }),
        );
        mount([live]);

        const stop = await screen.findByRole("button", { name: "Stop Live" });

        stop.focus();
        fireEvent.click(stop);
        await vi.waitFor(() => expect(harness.cancel).toHaveBeenCalledTimes(1));
        await act(async () => {
            finishStop();
        });

        expect(await screen.findByText("Stopped")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Stop Live" })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.textContent).toContain("Live");
    });

    it("moves focus off a Stop that goes when the list updates before the stop is answered", async () => {
        harness.cancel.mockReturnValue(new Promise(() => {}));

        const live = run({ childThreadId: "child-1", name: "Live", runId: "live" });
        const { queryClient } = mount([live]);
        const stop = await screen.findByRole("button", { name: "Stop Live" });

        stop.focus();
        fireEvent.click(stop);
        act(() => {
            queryClient.setQueryData(["listThreadSubAgentRuns"], [{ ...live, state: "cancelled" }]);
        });

        expect(await screen.findByText("Stopped")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Stop Live" })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.textContent).toContain("Live");
    });

    it("keeps focus on the run's line when the stopped run moves below the live ones", async () => {
        harness.cancel.mockReturnValue(new Promise(() => {}));

        const stopped = run({ childThreadId: "child-1", createdAt: 1, name: "Older", runId: "older" });
        const newer = run({ createdAt: 9, name: "Newer", runId: "newer", state: "succeeded" });
        const { queryClient } = mount([stopped, newer]);
        const stop = await screen.findByRole("button", { name: "Stop Older" });

        stop.focus();
        act(() => {
            queryClient.setQueryData(["listThreadSubAgentRuns"], [{ ...stopped, state: "cancelled" }, newer]);
        });

        expect(await screen.findByText("Stopped")).toBeTruthy();
        // The finished runs sort by age, so the stopped run is now below the newer one.
        expect(screen.getAllByRole("listitem")[0]?.textContent).toContain("Newer");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.textContent).toContain("Older");
    });

    it("labels a live run whose chat is gone as a deleted chat, with no link, and can still stop it", async () => {
        mount([run({ name: "", runId: "gone" })]);

        expect(await screen.findByText("Deleted chat")).toBeTruthy();
        expect(screen.queryByRole("link")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Stop Deleted chat" }));

        await vi.waitFor(() => expect(harness.cancel).toHaveBeenCalledWith({ runId: "gone" }));
    });

    it("moves focus to the panel toggle when the stopped run leaves the list altogether", async () => {
        harness.cancel.mockReturnValue(new Promise(() => {}));

        const gone = run({ name: "", runId: "gone" });
        const other = run({ createdAt: 9, name: "Other", runId: "other", state: "succeeded" });
        const { queryClient } = mount([gone, other]);
        const stop = await screen.findByRole("button", { name: "Stop Deleted chat" });

        stop.focus();
        act(() => {
            // The finished run of a gone chat is not listed, so its row and its Stop button both go.
            queryClient.setQueryData(["listThreadSubAgentRuns"], [other]);
        });

        await vi.waitFor(() => expect(screen.queryByRole("button", { name: "Stop Deleted chat" })).toBeNull());
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: PANEL_TOGGLE }));
    });

    it("keeps Stop focusable and ignores a second press while the stop is pending", async () => {
        harness.cancel.mockReturnValue(new Promise(() => {}));
        mount([run({ name: "Live", runId: "live" })]);

        const stop = await screen.findByRole("button", { name: "Stop Live" });

        stop.focus();
        fireEvent.click(stop);
        // The mutation's pending state reaches the component on the query client's own batching timer, which act does not flush.
        await vi.waitFor(() => expect(stop.getAttribute("aria-disabled")).toBe("true"));
        fireEvent.click(stop);

        expect(harness.cancel).toHaveBeenCalledTimes(1);
        expect(stop).toHaveProperty("disabled", false);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(stop);
    });

    it("opens a run's own thread from its name", async () => {
        mount([run({ childThreadId: "child-1", name: "Read the docs", runId: "r1" })]);

        fireEvent.click(await screen.findByText("Read the docs"));

        expect(harness.openChat).toHaveBeenCalledWith("child-1", expect.anything(), "lead-1");
    });

    it("starts closed when nothing is running, and opens on request", async () => {
        mount([run({ name: "Old job", runId: "r1", state: "succeeded" })]);

        const toggle = await screen.findByRole("button", { name: PANEL_TOGGLE });

        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByText("Old job")).toBeNull();

        expect(toggle.getAttribute("aria-controls")).toBeNull();

        fireEvent.click(toggle);

        expect(screen.getByText("Old job")).toBeTruthy();
        expect(toggle.getAttribute("aria-controls")).toBe(screen.getByRole("list").id);
    });

    it("stays open when the last live run ends, and a focused run link keeps its focus", async () => {
        const live = run({ childThreadId: "child-1", name: "Live", runId: "live" });
        const { queryClient } = mount([live]);

        const link = (await screen.findByText("Live")) as HTMLAnchorElement;

        link.focus();

        const finished = [{ ...live, state: "succeeded" as const }];

        harness.runs = finished;
        act(() => {
            queryClient.setQueryData(["listThreadSubAgentRuns"], finished);
        });

        expect(await screen.findByText("Done")).toBeTruthy();
        expect(screen.getByText("Live")).toBe(link);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(link);
        expect(screen.getByRole("button", { name: PANEL_TOGGLE }).getAttribute("aria-expanded")).toBe("true");
    });
});
