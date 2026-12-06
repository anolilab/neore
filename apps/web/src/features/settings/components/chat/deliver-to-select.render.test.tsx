import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DeliverToSelect from "./deliver-to-select";

const state = vi.hoisted(() => {
    return {
        connections: [] as Record<string, unknown>[],
        error: vi.fn(),
        mutate: vi.fn(),
        /** What the server answers to a save: its success or its failure callback is run. */
        saves: "success" as "failure" | "success",
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// A native select stands in for the popup one, whose positioning needs a browser.
vi.mock("@neore/ui/components/select", () => {
    return {
        Select: ({ children, onValueChange, value }: { children: React.ReactNode; onValueChange: (value: string) => void; value: string }) => (
            <select aria-label="Deliver to" onChange={(event) => onValueChange(event.target.value)} value={value}>
                {children}
            </select>
        ),
        SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
        SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => <option value={value}>{children}</option>,
        SelectTrigger: () => null,
        SelectValue: () => null,
    };
});

vi.mock("@/features/settings/connectors/messenger/hooks/use-messenger-connections", () => {
    return {
        useMessengerConnections: () => {
            return { data: state.connections };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutate: state.mutate };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = {
        mutationOptions: () => {
            return {};
        },
    };

    return {
        useCRPC: () => {
            return { tasks: { delivery: { setTaskDelivery: options } }, triggers: { delivery: { setTriggerDelivery: options } } };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: state.error } };
});

const connection = (overrides: Record<string, unknown>) => {
    return { _id: "c1", deliverable: true, displayName: null, platform: "telegram", platformUsername: "daniel", ...overrides };
};

const chosen = (): string => {
    const field = screen.getByLabelText("Deliver to");

    if (!(field instanceof HTMLSelectElement)) {
        throw new TypeError("The Deliver to field is not a select");
    }

    return field.value;
};

beforeEach(() => {
    state.connections = [];
    state.error.mockClear();
    state.saves = "success";
    state.mutate.mockReset();
    state.mutate.mockImplementation((_variables: unknown, options: { onError: () => void; onSuccess: () => void }) => {
        if (state.saves === "success") {
            options.onSuccess();
        } else {
            options.onError();
        }
    });
});

describe("DeliverToSelect", () => {
    it("shows nothing while no connection can receive a message", () => {
        state.connections = [connection({ deliverable: false })];

        const { container } = render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(container.textContent).toBe("");
    });

    it("is off by default and offers a paired chat", () => {
        state.connections = [connection({})];

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(screen.getByText("Deliver to my messenger")).toBeTruthy();
        expect(chosen()).toBe("__none__");
    });

    it("keeps the chosen connection visible even when it can no longer receive, so it can be switched off", () => {
        state.connections = [connection({ deliverable: false, displayName: "Team", platform: "slack", platformUsername: null })];

        render(<DeliverToSelect kind="task" taskId={"k1" as never} value={"c1" as never} />);

        expect(screen.getByRole("option", { name: "Slack (Team)" })).toBeTruthy();
        expect(chosen()).toBe("c1");
    });

    it("shows the saved choice even while the parent still holds the row it opened with", () => {
        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];

        render(<DeliverToSelect kind="task" taskId={"k1" as never} value={null} />);
        fireEvent.change(screen.getByLabelText("Deliver to"), { target: { value: "c2" } });

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: "c2", taskId: "k1" }, expect.anything());
        expect(chosen()).toBe("c2");
        expect(state.error).not.toHaveBeenCalled();
    });

    it("leaves the shown choice as saved when a save fails, and says so", () => {
        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];
        state.saves = "failure";

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c1" as never} />);
        fireEvent.change(screen.getByLabelText("Deliver to"), { target: { value: "c2" } });

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: "c2", triggerId: "t1" }, expect.anything());
        expect(chosen()).toBe("c1");
        expect(state.error).toHaveBeenCalledOnce();
    });

    it("saves switching it off as no connection", () => {
        state.connections = [connection({})];

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c1" as never} />);
        fireEvent.change(screen.getByLabelText("Deliver to"), { target: { value: "__none__" } });

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: null, triggerId: "t1" }, expect.anything());
        expect(chosen()).toBe("__none__");
    });
});
