import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DeliverToSelect from "./deliver-to-select";

const state = vi.hoisted(() => {
    return {
        connections: undefined as Record<string, unknown>[] | undefined,
        error: vi.fn(),
        failed: false,
        refetch: vi.fn(),
        mutate: vi.fn(),
        /** The saves asked for, in order, with the callbacks a settled one runs. */
        calls: [] as { settle: (outcome: "failure" | "success") => void; variables: { connectionId: null | string } }[],
        /** What the server answers to a save: its success or failure callback is run at once, or it stays pending until a test settles it. */
        saves: "success" as "failure" | "pending" | "success",
        /** The destination the server holds: each save lands when it settles, in the order they settle. */
        server: null as null | string,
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

// The button stands in for the design system's.
vi.mock("@neore/ui/components/button", () => {
    return {
        Button: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
            <button onClick={onClick} type="button">
                {children}
            </button>
        ),
    };
});

// A native select stands in for the popup one, whose positioning needs a browser.
vi.mock("@neore/ui/components/select", () => {
    return {
        Select: ({
            children,
            disabled,
            onValueChange,
            value,
        }: {
            children: React.ReactNode;
            disabled?: boolean;
            onValueChange: (value: string) => void;
            value: string;
        }) => (
            <select aria-label="Deliver to" disabled={disabled} onChange={(event) => onValueChange(event.target.value)} value={value}>
                {children}
            </select>
        ),
        SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
        SelectItem: ({ children, value }: { children: React.ReactNode; value: string }) => <option value={value}>{children}</option>,
        SelectTrigger: ({ "aria-describedby": describedBy, id }: { "aria-describedby"?: string; id?: string }) => (
            <span aria-describedby={describedBy} data-testid="select-trigger" id={id} />
        ),
        SelectValue: () => null,
    };
});

vi.mock("@/features/settings/connectors/messenger/hooks/use-messenger-connections", () => {
    return {
        useMessengerConnections: () => {
            return { data: state.connections, isError: state.failed, refetch: state.refetch };
        },
    };
});

// A mutation hook with the shape that matters: `isPending` while a save is out, and the hook-level callbacks run when it settles.
vi.mock("@tanstack/react-query", async () => {
    const { useState } = await import("react");

    return {
        useMutation: (options: { onError: () => void; onSuccess: (result: unknown, variables: { connectionId: null | string }) => void }) => {
            const [isPending, setPending] = useState(false);

            return {
                isPending,
                mutate: (variables: { connectionId: null | string }) => {
                    setPending(true);
                    state.calls.push({
                        settle: (outcome: "failure" | "success") => {
                            act(() => {
                                setPending(false);

                                if (outcome === "success") {
                                    state.server = variables.connectionId;
                                    options.onSuccess(null, variables);
                                } else {
                                    options.onError();
                                }
                            });
                        },
                        variables,
                    });
                    state.mutate(variables);

                    if (state.saves !== "pending") {
                        state.calls.at(-1)?.settle(state.saves);
                    }
                },
            };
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
    state.failed = false;
    state.refetch.mockReset();
    state.error.mockClear();
    state.saves = "success";
    state.calls = [];
    state.server = null;
    state.mutate.mockReset();
});

/** The server answers save number `index`: it lands on the server when it succeeds, then the component hears of it. */
const settle = (index: number, outcome: "failure" | "success"): void => {
    const call = state.calls[index];

    if (call === undefined) {
        throw new Error("no such save");
    }

    call.settle(outcome);
};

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

    it("describes the select with what an announcement holds, so a screen reader reads that the result stays in the app", () => {
        state.connections = [connection({})];

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        const describedBy = screen.getByTestId("select-trigger").getAttribute("aria-describedby");
        const description = screen.getByText(
            "Sends a short note and a link to your own chat when a run finishes with a result. The result itself never leaves the app.",
        );

        expect(describedBy).toBeTruthy();
        expect(description.id).toBe(describedBy);
    });

    it("keeps the chosen connection visible even when it can no longer receive, so it can be switched off", () => {
        state.connections = [connection({ deliverable: false, displayName: "Team", platform: "slack", platformUsername: null })];

        render(<DeliverToSelect kind="task" taskId={"k1" as never} value={"c1" as never} />);

        expect(screen.getByRole("option", { name: "Slack (Team)" })).toBeTruthy();
        expect(chosen()).toBe("c1");
    });

    it("shows the saved choice even while the parent still holds the row it opened with", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];

        render(<DeliverToSelect kind="task" taskId={"k1" as never} value={null} />);
        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: "c2", taskId: "k1" });
        expect(chosen()).toBe("c2");
        expect(state.error).not.toHaveBeenCalled();
    });

    it("leaves the shown choice as saved when a save fails, and says so", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];
        state.saves = "failure";

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c1" as never} />);
        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: "c2", triggerId: "t1" });
        expect(chosen()).toBe("c1");
        expect(state.error).toHaveBeenCalledOnce();
    });

    it("saves switching it off as no connection", async () => {
        const user = userEvent.setup();

        state.connections = [connection({})];

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c1" as never} />);
        await user.selectOptions(screen.getByLabelText("Deliver to"), "__none__");

        expect(state.mutate).toHaveBeenCalledWith({ connectionId: null, triggerId: "t1" });
        expect(chosen()).toBe("__none__");
    });

    it("tells the parent what a save the server accepted chose, so a snapshot of the row can follow", async () => {
        const user = userEvent.setup();

        const onSaved = vi.fn();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];

        render(<DeliverToSelect kind="task" onSaved={onSaved} taskId={"k1" as never} value={null} />);
        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");

        expect(onSaved).toHaveBeenCalledWith("c2");
    });

    it("shows the row's own value again once it moves, as when another tab clears the destination", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];

        const { rerender } = render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");
        expect(chosen()).toBe("c2");

        // The live row catches up with the save, and later another tab clears it.
        rerender(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c2" as never} />);
        expect(chosen()).toBe("c2");

        rerender(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);
        expect(chosen()).toBe("__none__");
    });

    it("says the connections could not be read, with a retry, instead of hiding as if there were none", async () => {
        const user = userEvent.setup();

        state.connections = undefined;
        state.failed = true;

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(screen.getByText("Could not load your messenger connections. Try again.")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Retry" }));

        expect(state.refetch).toHaveBeenCalledOnce();
    });

    it("stays hidden for a connections answer that came back empty, and while it loads", () => {
        state.connections = [];

        const { container, rerender } = render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(container.textContent).toBe("");

        state.connections = undefined;
        rerender(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(container.textContent).toBe("");
    });

    it("is not interactive while a save is pending, and shows that it is saving", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];
        state.saves = "pending";

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={null} />);

        expect(screen.queryByText("Saving…")).toBeNull();
        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");

        expect(screen.getByLabelText("Deliver to").hasAttribute("disabled")).toBe(true);
        expect(screen.getByText("Saving…")).toBeTruthy();

        settle(0, "success");

        expect(screen.getByLabelText("Deliver to").hasAttribute("disabled")).toBe(false);
        expect(screen.queryByText("Saving…")).toBeNull();
    });

    it("sends the saves one after the other, so the last choice is the one the server keeps", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];
        state.saves = "pending";

        const onSaved = vi.fn();

        render(<DeliverToSelect kind="trigger" onSaved={onSaved} triggerId={"t1" as never} value={null} />);

        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");

        // Chosen again while the first is still out: nothing more is sent, whatever the control receives.
        await user.selectOptions(screen.getByLabelText("Deliver to"), "__none__");
        expect(state.calls).toHaveLength(1);

        settle(0, "success");
        await user.selectOptions(screen.getByLabelText("Deliver to"), "__none__");
        settle(1, "success");

        expect(state.calls.map((call) => call.variables.connectionId)).toEqual(["c2", null]);
        expect(state.server).toBeNull();
        expect(chosen()).toBe("__none__");

        // The parent heard of each save that the server accepted, in order, so a snapshot of the row ends on what the server holds.
        expect(onSaved.mock.calls).toEqual([["c2"], [null]]);
    });

    it("lets the next choice through after a save failed, and shows the choice the server still has", async () => {
        const user = userEvent.setup();

        state.connections = [connection({}), connection({ _id: "c2", platform: "slack", platformUsername: "team" })];
        state.saves = "pending";

        render(<DeliverToSelect kind="trigger" triggerId={"t1" as never} value={"c1" as never} />);

        await user.selectOptions(screen.getByLabelText("Deliver to"), "c2");
        expect(chosen()).toBe("c2");

        settle(0, "failure");

        expect(chosen()).toBe("c1");
        expect(screen.getByLabelText("Deliver to").hasAttribute("disabled")).toBe(false);
        expect(state.error).toHaveBeenCalledOnce();
    });
});
