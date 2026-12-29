/** A schedule that was paused shows why, and the person can turn it back on where they read it. */
import type { Id } from "@neore/backend/dataModel";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import TaskSchedulePaused from "./task-schedule-paused";

const resume = vi.hoisted(() => vi.fn(async () => null));

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                tasks: {
                    functions: {
                        getTaskBoard: { queryKey: () => ["board"] },
                        resumeTaskSchedule: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: resume };
                            },
                        },
                    },
                },
            };
        },
    };
});

it("shows the reason, turns the schedule back on and reads the board again", async () => {
    const client = new QueryClient();

    client.setQueryData(["board"], {});
    render(
        <QueryClientProvider client={client}>
            <TaskSchedulePaused reason="The model is gone." taskId={"task_1" as Id<"tasks">} />
        </QueryClientProvider>,
    );

    expect(screen.getByText("The model is gone.")).toBeTruthy();

    await userEvent.setup().click(screen.getByRole("button", { name: "Turn back on" }));
    await waitFor(() => expect(resume).toHaveBeenCalledWith({ taskId: "task_1" }, expect.anything()));
    await waitFor(() => expect(client.getQueryState(["board"])?.isInvalidated).toBe(true));
});
