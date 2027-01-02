/** The switch that lets coding agents on the person's computers use one server: who sees it, and what it sends. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { CodingAgentSwitch } from "./coding-agent-switch";

const harness = vi.hoisted(() => {
    return { allowed: [] as string[], devices: [] as object[], sent: [] as unknown[] };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, read: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: async () => read(), queryKey: [key] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                acp: {
                    connected_servers: {
                        listCodingAgentServers: query("allowed", () => harness.allowed),
                        setCodingAgentServer: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: unknown) => {
                                        harness.sent.push(args);
                                    },
                                };
                            },
                        },
                    },
                },
                devices: { functions: { listDevices: query("devices", () => harness.devices) } },
            };
        },
    };
});

const KEY = "mcp=https%3A%2F%2Fdocs.example%2Fmcp";

const queries = { client: new QueryClient() };

const renderSwitch = (sharesAddress = false): void => {
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queries.client}>{children}</QueryClientProvider>;

    render(<CodingAgentSwitch server={{ url: "https://docs.example/mcp" }} sharesAddress={sharesAddress} />, { wrapper });
};

beforeEach(() => {
    queries.client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    Object.assign(harness, { allowed: [], devices: [{ _id: "d1" }], sent: [] });
});

describe("the coding agents switch", () => {
    it("is off until switched on, and names the server by its key", async () => {
        renderSwitch();

        const control = await screen.findByRole("switch", { name: "Use in coding agents on my computers" });

        expect(control.getAttribute("aria-checked")).toBe("false");
        await userEvent.click(control);
        await waitFor(() => expect(harness.sent).toEqual([{ allowed: true, serverKey: KEY }]));
    });

    it("is not shown without a paired computer, unless it is on and can be taken back", async () => {
        harness.devices = [];

        renderSwitch();

        await waitFor(() => expect(queries.client.isFetching()).toBe(0));
        expect(screen.queryByRole("switch")).toBeNull();

        harness.allowed = [KEY];
        await queries.client.invalidateQueries();

        const control = await screen.findByRole("switch");

        expect(control.getAttribute("aria-checked")).toBe("true");
    });

    it("cannot be switched on for one of two servers at the same address", async () => {
        renderSwitch(true);

        const control = await screen.findByRole("switch");

        await userEvent.click(control);
        expect(screen.getByText("same address", { exact: false })).toBeTruthy();
        expect(harness.sent).toEqual([]);
    });

    it("lets coding agents read the person's chats and work on pull requests only once switched on, and says what they can change and what that risks", async () => {
        const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queries.client}>{children}</QueryClientProvider>;

        render(<CodingAgentSwitch server={{ neoreTools: true }} />, { wrapper });

        const control = await screen.findByRole("switch", { name: "Let coding agents read my chats and work on pull requests" });

        expect(control.getAttribute("aria-checked")).toBe("false");
        expect(screen.getByText("anywhere it can reach", { exact: false })).toBeTruthy();
        expect(screen.getByText("They can also change the pull requests linked to their chat, as you", { exact: false })).toBeTruthy();
        expect(screen.getByText("They can also start workers", { exact: false })).toBeTruthy();
        expect(screen.getByText("the agent never gets it", { exact: false })).toBeTruthy();
        expect(screen.getByText("You are asked before every follow-up and every worker on a computer", { exact: false })).toBeTruthy();
        await userEvent.click(control);
        await waitFor(() => expect(harness.sent).toEqual([{ allowed: true, serverKey: "neore=tools" }]));
    });
});
