// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => {
    return { answer: null as unknown, reads: 0 };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    host_context: {
                        previewHostContext: {
                            queryOptions: (args: unknown) => {
                                return {
                                    enabled: typeof args !== "symbol",
                                    queryFn: async () => {
                                        backend.reads += 1;

                                        if (backend.answer instanceof Error) {
                                            throw backend.answer;
                                        }

                                        return backend.answer;
                                    },
                                    queryKey: ["preview"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: HostGuidance } = await import("./host-guidance");

const open = async (): Promise<void> => {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <HostGuidance threadId="t1" />
        </QueryClientProvider>,
    );

    expect(backend.reads).toBe(0);

    await userEvent.click(screen.getByRole("button", { name: "Skills, rules and notes" }));
};

beforeEach(() => {
    backend.reads = 0;
});

describe(HostGuidance, () => {
    it("reads nothing until it is opened, then lists what is told and what was left out", async () => {
        backend.answer = {
            entries: [{ bytes: 5000, kind: "rule_file", name: "Tooling" }],
            omitted: [{ bytes: 90_000, kind: "skill", name: "/huge", reason: "size" }],
            state: "pending",
        };
        await open();

        await expect(screen.findByText("Goes to the agent with your next message.")).resolves.toBeTruthy();
        expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
            "ToolingRule file · 5 KB",
            "/hugeSkill · 88 KB · left out: too large to send",
        ]);
    });

    it.each([
        ["withdrawn", "withdrawn, not removed from its memory"],
        ["off", "open the Neore app there"],
        ["other_projects", "only work on other projects"],
        ["too_large", "too large to send"],
        ["empty", "Nothing to send"],
    ])("says why nothing is listed when it is %s", async (state, text) => {
        backend.answer = { entries: [], omitted: [], state };
        await open();

        await expect(screen.findByText(text, { exact: false })).resolves.toBeTruthy();
        expect(screen.queryByRole("list")).toBeNull();
    });

    it("says that it could not be read, and that a chat has none", async () => {
        backend.answer = new Error("down");
        await open();
        await expect(screen.findByText("Could not load what the agent was told.")).resolves.toBeTruthy();
    });
});
