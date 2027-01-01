import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import DeviceUnattended from "./device-unattended";

const { switchOff } = vi.hoisted(() => {
    return { switchOff: vi.fn(async (_variables: unknown) => null) };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                devices: {
                    functions: {
                        switchOffUnattended: {
                            mutationOptions: () => {
                                return { mutationFn: switchOff };
                            },
                        },
                    },
                },
            };
        },
    };
});

describe("<DeviceUnattended>", () => {
    it("turns one agent in one folder off, and leaves the others", async () => {
        const user = userEvent.setup();

        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceUnattended
                    deviceId="d1"
                    name="Laptop"
                    offers={[
                        { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", unattendedOthers: true },
                        { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" },
                    ]}
                />
            </QueryClientProvider>,
        );
        await user.click(screen.getByRole("button", { name: "Turn off starts of Codex without you in neore on Laptop" }));

        await waitFor(() => expect(switchOff.mock.calls).toHaveLength(1));
        expect(switchOff.mock.calls[0]?.[0]).toStrictEqual({ agentKey: "codex", deviceId: "d1", folderId: "f1" });

        // The part for webhooks alone, where it is on.
        await user.click(screen.getByRole("button", { name: "Turn off starts of Claude Code by webhooks in neore on Laptop" }));
        await waitFor(() => expect(switchOff.mock.calls).toHaveLength(2));
        expect(switchOff.mock.calls[1]?.[0]).toStrictEqual({ agentKey: "claude", deviceId: "d1", folderId: "f1", onlyOthers: true });
        expect(screen.queryByRole("button", { name: "Turn off starts of Codex by webhooks in neore on Laptop" })).toBeNull();
    });
});
