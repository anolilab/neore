import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DeliverToSelect from "./deliver-to-select";

const state = vi.hoisted(() => {
    return { connections: [] as Record<string, unknown>[] };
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
            return { mutate: vi.fn() };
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
    return { toast: { error: vi.fn() } };
});

const connection = (overrides: Record<string, unknown>) => {
    return { _id: "c1", deliverable: true, displayName: null, platform: "telegram", platformUsername: "daniel", ...overrides };
};

beforeEach(() => {
    state.connections = [];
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
        expect(screen.getByText("Not sent")).toBeTruthy();
    });

    it("keeps the chosen connection visible even when it can no longer receive, so it can be switched off", () => {
        state.connections = [connection({ deliverable: false, platform: "slack", platformUsername: null, displayName: "Team" })];

        render(<DeliverToSelect kind="task" taskId={"k1" as never} value={"c1" as never} />);

        expect(screen.getAllByText("Slack (Team)").length).toBeGreaterThan(0);
    });
});
