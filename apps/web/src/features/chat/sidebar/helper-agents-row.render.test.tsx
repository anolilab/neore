// @vitest-environment jsdom

/** The Context box's row of the agents a coding agent started: named with their state while the turn runs, counted with no name afterwards. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HelperAgentsRow from "./helper-agents-row";

const server = vi.hoisted(() => {
    return { asked: [] as unknown[], body: null as unknown };
});
const chat = vi.hoisted(() => {
    return { messages: [] as unknown[] };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});
vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    streaming: {
                        getStreamBody: {
                            queryOptions: (args: unknown) => {
                                const skipped = typeof args === "symbol";

                                if (!skipped) {
                                    server.asked.push(args);
                                }

                                return { enabled: !skipped, queryFn: () => server.body, queryKey: ["body", skipped ? "none" : args] };
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: chat.messages };
        },
    };
});

const LONG_NAME = "Check every currency against what the payment provider answers, one by one";

const running = (helpers: unknown) => {
    return { hostActivity: { helpers, tools: [] }, reasoning: "", status: "streaming", text: "" };
};

const saved = (hostHelpers: Record<string, unknown>) => {
    return { hostHelpers: { done: 0, failed: 0, stopped: 0, times: [], unfinished: 0, ...hostHelpers }, id: "m", role: "assistant" };
};

const renderRow = (props: { liveStreamId?: string; reportsHelpers?: boolean } = {}) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
        <QueryClientProvider client={client}>
            <HelperAgentsRow reportsHelpers threadId="t1" {...props} />
        </QueryClientProvider>,
    );

    return { ...view, settled: async () => await waitFor(() => expect(client.isFetching()).toBe(0)) };
};

beforeEach(() => {
    server.asked = [];
    server.body = null;
    chat.messages = [];
});

describe("the helper agents row", () => {
    it("names each helper with its state while the turn runs, a few of them, and counts the rest", async () => {
        server.body = running({
            rows: [
                { id: "a", status: "running", title: LONG_NAME },
                { durationMs: 21_000, id: "b", status: "done", title: "Find unused helpers" },
                { id: "c", status: "failed", title: "Read the changelog" },
                { id: "d", status: "stopped", title: "Draft the notes" },
            ],
            running: 1,
            total: 6,
        });
        renderRow({ liveStreamId: "s1" });

        expect(await screen.findByText("Helper agents · 1 running")).toBeDefined();

        const rows = screen.getAllByRole("listitem");

        expect(rows.map((row) => row.textContent)).toEqual([`${LONG_NAME}Running`, "Find unused helpersDone, 21 sec", "Read the changelogFailed"]);
        // Cut by the style alone: the whole name is the text a screen reader gets, and the hover.
        expect(within(rows[0] as HTMLElement).getByTitle(LONG_NAME).textContent).toBe(LONG_NAME);
        expect(screen.getByText("3 more")).toBeDefined();
        // Nothing in the chat shows a helper's own work, so nothing here is pressed.
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("names a helper whose state is not known without one, and gives no number of running ones", async () => {
        server.body = running({
            rows: [
                { id: "a", status: "running", title: "Find unused helpers" },
                { id: "b", title: "Read the changelog" },
            ],
            running: 0,
            total: 2,
        });
        renderRow({ liveStreamId: "s1" });

        expect(await screen.findByText("Helper agents")).toBeDefined();
        expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Find unused helpersRunning", "Read the changelog"]);
    });

    it("says counts, results and times of the newest reply that had helpers, and no name", () => {
        chat.messages = [
            saved({ done: 9 }),
            saved({
                done: 1,
                failed: 1,
                times: [
                    { durationMs: 58_000, result: "done" },
                    { durationMs: 21_000, result: "failed" },
                ],
            }),
            { id: "later", role: "assistant" },
        ];
        renderRow();

        expect(screen.getByText("Helper agents")).toBeDefined();
        expect(screen.getByText("2 helpers · 1 done, 1 failed")).toBeDefined();
        expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(["Done, 58 sec", "Failed, 21 sec"]);
    });

    it("says how the others ended, and lists no time the computer did not send", () => {
        chat.messages = [saved({ stopped: 1, unfinished: 2 })];
        renderRow();

        expect(screen.getByText("3 helpers · 1 stopped, 2 not finished")).toBeDefined();
        expect(screen.queryByRole("list")).toBeNull();
    });

    it("keeps the earlier reply's counts while a turn that started no helper runs", async () => {
        server.body = { hostActivity: { tools: [] }, reasoning: "", status: "streaming", text: "" };
        chat.messages = [saved({ done: 1 })];
        const { settled } = renderRow({ liveStreamId: "s1" });

        await settled();

        expect(screen.getByText("1 helper · 1 done")).toBeDefined();
    });

    it("shows nothing where the newest reply that had helpers does not tell them, whatever an earlier one counted", () => {
        chat.messages = [saved({ done: 2 }), { hostHelpers: { untold: true }, id: "cut", role: "assistant" }, { id: "later", role: "assistant" }];
        const { container } = renderRow();

        expect(container.textContent).toBe("");
    });

    it("shows nothing while a turn runs with more helpers than are counted", async () => {
        server.body = running({ rows: [], running: 0, total: 0 });
        chat.messages = [saved({ done: 2 })];
        const { container, settled } = renderRow({ liveStreamId: "s1" });

        await settled();

        expect(container.textContent).toBe("");
    });

    it("draws nothing, and asks nothing of the running turn, for an agent that does not report its helpers", async () => {
        server.body = running({ rows: [{ id: "a", status: "running", title: "Task" }], running: 1, total: 1 });
        chat.messages = [saved({ done: 2 })];
        const { container, settled } = renderRow({ liveStreamId: "s1", reportsHelpers: false });

        await settled();

        expect(server.asked).toEqual([]);
        expect(container.textContent).toBe("");
    });
});
