// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});
vi.mock("@/lib/lunora/crpc", () => {
    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return {
                    mutationFn: async ({ botId }: { botId: string }) => {
                        calls.push(`${name} ${botId}`);

                        return true;
                    },
                };
            },
        };
    };

    return {
        useCRPC: () => {
            return { bots: { computers: { deleteBotComputer: mutation("delete"), pauseBotComputer: mutation("pause") } } };
        },
    };
});

const { default: BotComputerStatus } = await import("./bot-computer-status");

type Computer = Parameters<typeof BotComputerStatus>[0]["computer"];

const show = (computer: Computer, over: { computerEnabled?: boolean; disabled?: boolean } = {}) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <BotComputerStatus
                bot={{ _id: "b1", computerEnabled: over.computerEnabled ?? true, name: "Scout" }}
                computer={computer}
                disabled={over.disabled ?? false}
                isLoaded
            />
        </QueryClientProvider>,
    );

beforeEach(() => {
    calls.length = 0;
});

describe("a bot's computer in the bot list", () => {
    it("says that there is none yet, and nothing for a bot that may not have one", () => {
        const { container } = show(undefined, { computerEnabled: false });

        expect(container.textContent).toBe("");
        show(undefined);
        expect(screen.getByText("Has a computer. It starts with the bot's first command.")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("pauses a running one, and offers no pause for one that sleeps or starts", async () => {
        const { unmount } = show({ botId: "b1", lastUsedAt: 0, state: "running" });

        await userEvent.click(screen.getByRole("button", { name: "Pause the computer of Scout" }));
        await waitFor(() => expect(calls).toStrictEqual(["pause b1"]));
        unmount();

        show({ botId: "b1", lastUsedAt: 0, state: "paused" });
        expect(screen.getByRole("status").textContent).toContain("It wakes when the bot needs it");
        expect(screen.queryByRole("button", { name: "Pause the computer of Scout" })).toBeNull();
    });

    it("deletes one only after the person confirmed what is lost, also when the bot's switch is off by now", async () => {
        show({ botId: "b1", lastUsedAt: 0, state: "paused" }, { computerEnabled: false });
        await userEvent.click(screen.getByRole("button", { name: "Delete the computer of Scout" }));
        expect(calls).toStrictEqual([]);
        expect(await screen.findByText("Every file and program on it is lost", { exact: false })).toBeTruthy();
        await userEvent.click(screen.getByRole("button", { name: "Delete computer" }));
        await waitFor(() => expect(calls).toStrictEqual(["delete b1"]));
    });
});
