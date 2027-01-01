import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AgentResets from "./agent-resets";
import OpenResets from "./open-resets";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)) };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "u1" } } };
        },
    };
});

const native = vi.hoisted(() => {
    return { isSupported: true, readAgentResets: vi.fn(), runAgentReset: vi.fn() };
});

const toasts = vi.hoisted(() => {
    return { error: vi.fn(), info: vi.fn(), success: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast: toasts };
});
vi.mock("@/lib/native/agent-resets", () => native);
vi.mock("@/lib/native/use-native-capability", () => {
    return { useNativeCapability: () => native.isSupported };
});

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

const TWO = [{ expiresAt: Date.UTC(2026, 11, 30, 12), id: "codex", isOpen: false, label: "Codex", left: 2 }];

beforeEach(() => {
    vi.resetAllMocks();
    native.isSupported = true;
    native.readAgentResets.mockResolvedValue(TWO);
});

describe("AgentResets", () => {
    it("says how many are left, uses one on a click, and asks again what is left", async () => {
        const user = userEvent.setup();

        native.runAgentReset.mockResolvedValue("used");
        render(<AgentResets id="codex" />, { wrapper });
        expect(await screen.findByText("2 resets left · The next one expires on Dec 30, 2026")).toBeDefined();

        native.readAgentResets.mockResolvedValue([]);
        await user.click(screen.getByRole("button", { name: "Use a reset" }));

        await waitFor(() => expect(toasts.success).toHaveBeenCalledWith("Your limits are cleared."));
        expect(native.runAgentReset.mock.calls).toEqual([["codex"]]);
        await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    });

    it("says nothing when the person said no", async () => {
        const user = userEvent.setup();

        native.runAgentReset.mockResolvedValue("cancelled");
        render(<AgentResets id="codex" />, { wrapper });
        await user.click(await screen.findByRole("button", { name: "Use a reset" }));
        await waitFor(() => expect(native.readAgentResets).toHaveBeenCalledTimes(2));

        expect(toasts.info).not.toHaveBeenCalled();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says that nothing was used when it could not be sent", async () => {
        const user = userEvent.setup();

        native.runAgentReset.mockRejectedValue(new Error("not signed in"));
        render(<AgentResets id="codex" />, { wrapper });
        await user.click(await screen.findByRole("button", { name: "Use a reset" }));

        await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("That did not work. No reset was used."));
    });

    it("says that nobody knows after a lost answer, and offers to find out although none is left", async () => {
        const user = userEvent.setup();

        native.readAgentResets.mockResolvedValue([{ id: "codex", isOpen: true, label: "Codex", left: 0 }]);
        native.runAgentReset.mockResolvedValueOnce("unanswered").mockResolvedValueOnce("already_used");
        render(<AgentResets id="codex" />, { wrapper });

        // Still open after a try that found out nothing.
        await user.click(await screen.findByRole("button", { name: "Try again" }));
        await waitFor(() => expect(native.readAgentResets).toHaveBeenCalledTimes(2));
        expect(screen.getByText("nobody knows yet if the reset was used", { exact: false })).toBeDefined();
        expect(toasts.info).not.toHaveBeenCalled();

        native.readAgentResets.mockResolvedValue([]);
        await user.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(toasts.info).toHaveBeenCalledWith("That reset was used already."));
        await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    });

    it("cannot be started twice, also not from a tab that was opened again meanwhile", async () => {
        const user = userEvent.setup();
        const client = new QueryClient();
        const shared = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

        native.runAgentReset.mockReturnValue(new Promise(() => {}));

        const { unmount } = render(<AgentResets id="codex" />, { wrapper: shared });

        await user.click(await screen.findByRole("button", { name: "Use a reset" }));
        unmount();
        render(<AgentResets id="codex" />, { wrapper: shared });

        const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Use a reset" });

        expect(button.disabled).toBe(true);
    });

    it("shows nothing for an agent without resets, and asks nothing of a shell that has none", async () => {
        const { unmount } = render(<AgentResets id="claude" />, { wrapper });

        await waitFor(() => expect(native.readAgentResets).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("button")).toBeNull();
        unmount();

        native.isSupported = false;
        render(<AgentResets id="codex" />, { wrapper });
        expect(screen.queryByRole("button")).toBeNull();
        expect(native.readAgentResets).toHaveBeenCalledTimes(1);
    });
});

describe("OpenResets", () => {
    it("keeps the way to find out what became of a try, for an agent whose limits are not shown", async () => {
        native.readAgentResets.mockResolvedValue([
            { id: "codex", isOpen: true, label: "Codex", left: 0 },
            { id: "codex-work", isOpen: false, label: "Codex at work", left: 1 },
        ]);

        const { rerender } = render(<OpenResets shown={["claude"]} />, { wrapper });
        const codex = within(await screen.findByRole("region", { name: "Codex" }));

        expect(codex.getByRole("button", { name: "Try again" })).toBeDefined();
        // Resets without a try stand under the limits they clear, and nowhere else.
        expect(screen.getAllByRole("region")).toHaveLength(1);

        rerender(<OpenResets shown={["codex"]} />);
        expect(screen.queryByRole("region")).toBeNull();
    });
});
