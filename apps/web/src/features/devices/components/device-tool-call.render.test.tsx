/**
 * A device call that left its command running: the row offers a stop for as long as the backend says it may run.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import DeviceToolCall from "./device-tool-call";

const { jobEnded, jobWakes, stopDeviceJob } = vi.hoisted(() => {
    return {
        jobEnded: { value: false },
        jobWakes: { value: false },
        stopDeviceJob: vi.fn(async (_variables: unknown) => {
            return { requested: true };
        }),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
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
                devices: {
                    functions: {
                        getDeviceCallByToolCall: {
                            queryOptions: (args: unknown) => {
                                return {
                                    queryFn: async () => {
                                        return {
                                            jobExpiresAt: Date.now() + 60_000,
                                            ...(jobEnded.value && { jobEnded: true }),
                                            ...(jobWakes.value && { jobWakes: true }),
                                        };
                                    },
                                    queryKey: ["call", args],
                                };
                            },
                        },
                        stopDeviceJob: {
                            mutationOptions: () => {
                                return { mutationFn: stopDeviceJob };
                            },
                        },
                    },
                },
            };
        },
    };
});

const part = {
    input: { command: "npm run dev" },
    output: { backgrounded: true, ok: true, output: "" },
    state: "output-available",
    toolCallId: "tc1",
    type: "tool-shell_run",
};

const WAKES_NOTE = /The assistant replies here when it ends/u;
const STILL_RUNNING = /Still running/u;

describe("<DeviceToolCall> with a command left running", () => {
    it("says that the assistant replies when a command that wakes the chat ends", async () => {
        jobWakes.value = true;
        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceToolCall part={part as never} />
            </QueryClientProvider>,
        );

        await expect(screen.findByText(WAKES_NOTE)).resolves.toBeTruthy();
        expect(screen.getByRole("button", { name: "Stop command" })).toBeTruthy();
        jobWakes.value = false;
    });

    it("says that an ended command waits for the chat, and offers to call the reply off", async () => {
        jobEnded.value = true;
        jobWakes.value = true;
        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceToolCall part={part as never} />
            </QueryClientProvider>,
        );

        await expect(screen.findByRole("button", { name: "Cancel reply" })).resolves.toBeTruthy();
        expect(screen.queryByText(STILL_RUNNING)).toBeNull();
        jobEnded.value = false;
        jobWakes.value = false;
    });

    it("stops it on request and says so", async () => {
        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceToolCall part={part as never} />
            </QueryClientProvider>,
        );

        const stop = await screen.findByRole("button", { name: "Stop command" });

        fireEvent.click(stop);

        await waitFor(() => {
            expect(screen.getByText("Stopping the background command…")).toBeTruthy();
        });
        expect(stopDeviceJob.mock.calls[0]?.[0]).toStrictEqual({ toolCallId: "tc1" });
        // The computer may never answer: the person can ask again.
        expect(stop.hasAttribute("disabled")).toBe(false);
    });

    it("says when the command ends on a computer that cannot be reached now", async () => {
        stopDeviceJob.mockResolvedValueOnce({ noted: true, requested: false } as never);
        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceToolCall part={part as never} />
            </QueryClientProvider>,
        );
        fireEvent.click(await screen.findByRole("button", { name: "Stop command" }));
        await expect(screen.findByRole("alert")).resolves.toHaveProperty("textContent", expect.stringContaining("The command ends soon after it is back."));
    });
});

const SCREEN_TEXT = /The screen now\./u;

describe("<DeviceToolCall> of a simulator", () => {
    it("shows the screen as a picture, from the result or its saved link, and never as text", async () => {
        const show = (output: object) =>
            render(
                <QueryClientProvider client={new QueryClient()}>
                    <DeviceToolCall
                        part={{ input: {}, output, state: "output-available", toolCallId: "tc2", type: "tool-device_abc123__simulator_look" } as never}
                    />
                </QueryClientProvider>,
            );
        const { unmount } = show({ ok: true, output: "The screen now.", screenshot: "/9j/AAAA", screenshotFormat: "jpeg" });

        const inline = await screen.findByRole("img");

        expect(inline.getAttribute("src")).toBe("data:image/jpeg;base64,/9j/AAAA");
        fireEvent.click(screen.getByRole("button"));
        expect(screen.getByText(SCREEN_TEXT).textContent).not.toContain("/9j/AAAA");
        unmount();

        show({ ok: true, output: "", screenshotFormat: "jpeg", screenshotUrl: "https://files.example/x.jpg?sig=1" });

        const saved = await screen.findByRole("img");

        expect(saved.getAttribute("src")).toBe("https://files.example/x.jpg?sig=1");
    });
});
