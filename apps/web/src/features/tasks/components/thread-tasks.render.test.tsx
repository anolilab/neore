// @vitest-environment jsdom
/** A chat names the tasks it belongs to, says when each runs next or that it does not, and pauses and resumes their schedules. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

import ThreadTasks from "./thread-tasks";

const harness = vi.hoisted(() => {
    return {
        pause: vi.fn(async () => null),
        resume: vi.fn(async () => null),
        tasks: [] as unknown[],
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: () => "6 Nov, 09:00" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, search, to, ...props }: { children: ReactNode; search: { task: string }; to: string }) => (
            <a href={`${to}?task=${search.task}`} {...props}>
                {children}
            </a>
        ),
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                tasks: {
                    functions: {
                        getTaskBoard: { queryKey: () => ["board"] },
                        getThreadTasks: {
                            queryKey: () => ["thread-tasks"],
                            queryOptions: () => {
                                return { queryFn: async () => harness.tasks, queryKey: ["thread-tasks"] };
                            },
                        },
                        pauseTaskSchedule: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: harness.pause };
                            },
                        },
                        resumeTaskSchedule: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: harness.resume };
                            },
                        },
                    },
                },
            };
        },
    };
});

const task = (overrides: Record<string, unknown>) => {
    return { _id: "task_1", canPause: true, lastEnd: null, nextRunAt: 1, paused: null, repeats: true, status: "done", title: "News", ...overrides };
};

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ThreadTasks threadId="thread_1" />
        </QueryClientProvider>,
    );

afterEach(() => {
    harness.pause.mockClear();
    harness.resume.mockClear();
});

it("shows the next run, pauses the schedule and links to the task", async () => {
    harness.tasks = [task({})];
    show();

    await screen.findByText("Next run: 6 Nov, 09:00");
    expect(screen.getByRole("link", { name: "Open the task News" }).getAttribute("href")).toBe("/tasks?task=task_1");

    await userEvent.setup().click(screen.getByRole("button", { name: "Pause the schedule of News" }));
    await waitFor(() => expect(harness.pause).toHaveBeenCalledWith({ taskId: "task_1" }, expect.anything()));
});

it("says a schedule is paused and resumes it", async () => {
    harness.tasks = [task({ canPause: false, nextRunAt: null, paused: { byPerson: true, reason: "You paused this schedule." } })];
    show();

    await screen.findByText("Paused");
    await userEvent.setup().click(screen.getByRole("button", { name: "Resume the schedule of News" }));
    await waitFor(() => expect(harness.resume).toHaveBeenCalledWith({ taskId: "task_1" }, expect.anything()));
});

it.each([
    ["Paused after runs could not start or failed", { canPause: false, nextRunAt: null, paused: { byPerson: false, reason: "The model is gone." } }],
    ["Stopped", { canPause: false, nextRunAt: null }],
    ["The next run follows this one", { nextRunAt: null, status: "running" }],
    ["Needs review", { nextRunAt: null, status: "needs_review" }],
    // The sweep skips every slot of these, so no time is named although the schedule holds one.
    ["Needs review", { status: "needs_review" }],
    ["Blocked", { status: "blocked" }],
    ["Paused · Running", { canPause: false, nextRunAt: null, paused: { byPerson: true, reason: "You paused this schedule." }, status: "running" }],
    ["To do", { canPause: false, nextRunAt: null, repeats: false, status: "todo" }],
])("says %s", async (text, overrides) => {
    harness.tasks = [task(overrides)];
    show();

    expect(await screen.findByText(text)).toBeTruthy();
});
