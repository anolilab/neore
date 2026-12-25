/** A branch step edits its rule as data, and points out a condition written as code. */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { BranchNodeData } from "../../types";
import BranchNode from "./branch-node";

const { updateNode } = vi.hoisted(() => {
    return { updateNode: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { message: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("../../stores/workflow-store", () => {
    const state = { edges: [{ source: "fetch", target: "check" }], nodes: [{ data: { label: "Fetch" }, id: "fetch", type: "ai" }], updateNode };

    return { useWorkflowStore: (select: (value: typeof state) => unknown) => select(state) };
});

vi.mock("./base-node", () => {
    return { default: ({ children }: { children: ReactNode }) => <div>{children}</div> };
});

afterEach(cleanup);

const show = (data: Partial<BranchNodeData>) =>
    render(
        <BranchNode
            {...({
                data: {
                    branches: [
                        { id: "true", label: "True" },
                        { id: "false", label: "False" },
                    ],
                    label: "Branch",
                    ...data,
                },
                id: "check",
            } as unknown as Parameters<typeof BranchNode>[0])}
        />,
    );

describe("a branch step's rule", () => {
    it("shows a simple condition written as code as the rule it means, and saves the edit as data without the code", () => {
        show({ condition: "nodeOutputs.fetch.count > 2" });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByLabelText("Compare the result of").textContent).toContain("Fetch");

        fireEvent.change(screen.getByLabelText("Value"), { target: { value: "5" } });

        expect(updateNode).toHaveBeenCalledWith("check", {
            branches: [
                { condition: undefined, id: "true", label: "True", predicate: { left: "fetch.count", op: "gt", right: 5 } },
                { id: "false", label: "False" },
            ],
            condition: undefined,
        });
    });

    it("says that a condition it cannot convert no longer runs, and shows its text", () => {
        show({ condition: "input.a && input.b" });

        expect(screen.getByRole("alert").textContent).toContain("input.a && input.b");
    });
});
