import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import DeviceKeyStarts from "./device-key-starts";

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
                        switchOffKeyStarts: {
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

describe("<DeviceKeyStarts>", () => {
    it("turns starts from API keys off", async () => {
        const user = userEvent.setup();

        render(
            <QueryClientProvider client={new QueryClient()}>
                <DeviceKeyStarts deviceId="d1" name="Laptop" />
            </QueryClientProvider>,
        );
        await user.click(screen.getByRole("button", { name: "Turn off starts from API keys on Laptop" }));

        await waitFor(() => expect(switchOff.mock.calls[0]?.[0]).toStrictEqual({ deviceId: "d1" }));
    });
});
