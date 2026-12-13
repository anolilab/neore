/**
 * A run that skipped the repository's setup for lack of approval offers "Approve setup", which records the approval
 * for that repository and script id; it never runs anything itself.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SetupApprovalButton from "./setup-approval-button";

const { mutate, showSuccess } = vi.hoisted(() => {
    return { mutate: vi.fn(), showSuccess: vi.fn() };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                coding_agents: {
                    functions: {
                        approveRepoSetup: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutate };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showSuccess };
});

const SHA = "a".repeat(40);
const APPROVAL = { repoUrl: "https://github.com/acme/app", setupSha: SHA };

describe("SetupApprovalButton", () => {
    beforeEach(() => {
        mutate.mockClear();
        showSuccess.mockClear();
    });

    it("offers nothing for a run that was not skipped for lack of approval", () => {
        render(<SetupApprovalButton approval={null} runId={"run-1" as never} />);

        expect(screen.queryByRole("button", { name: "Approve setup" })).toBeNull();
    });

    it("shows the action for an unapproved setup, naming the script it would approve", () => {
        render(<SetupApprovalButton approval={APPROVAL} runId={"run-1" as never} />);

        expect(screen.getByRole("button", { name: "Approve setup" })).toBeTruthy();
        expect(screen.getByText(SHA.slice(0, 12), { exact: false })).toBeTruthy();
    });

    it("approves that repository and script id, and does not start a run", () => {
        render(<SetupApprovalButton approval={APPROVAL} runId={"run-1" as never} />);

        fireEvent.click(screen.getByRole("button", { name: "Approve setup" }));

        expect(mutate).toHaveBeenCalledWith({ repoUrl: APPROVAL.repoUrl, runId: "run-1", setupSha: SHA }, expect.any(Object));
    });

    it("keeps the confirmation when the run's request is cleared by the approval itself", () => {
        mutate.mockImplementation((_variables: unknown, options: { onSuccess: () => void }) => options.onSuccess());

        const { rerender } = render(<SetupApprovalButton approval={APPROVAL} runId={"run-1" as never} />);

        fireEvent.click(screen.getByRole("button", { name: "Approve setup" }));
        // The server clears the request as it answers it; the live query then hands the component null.
        rerender(<SetupApprovalButton approval={null} runId={"run-1" as never} />);

        expect(screen.getByRole("status").textContent).toContain(SHA.slice(0, 12));
        expect(screen.getByRole("status").textContent).toContain("Start a new run");
    });

    it("tells the person to start a new run once approved", () => {
        mutate.mockImplementation((_variables: unknown, options: { onSuccess: () => void }) => options.onSuccess());
        render(<SetupApprovalButton approval={APPROVAL} runId={"run-1" as never} />);

        fireEvent.click(screen.getByRole("button", { name: "Approve setup" }));

        expect(screen.queryByRole("button", { name: "Approve setup" })).toBeNull();
        expect(screen.getByRole("status").textContent).toContain("Start a new run");
    });
});
