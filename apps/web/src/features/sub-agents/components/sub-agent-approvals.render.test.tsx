// @vitest-environment jsdom

/** A sub-agent's request on its card: the hidden-character warning follows the server's word on the arguments, whatever the tool is called. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ToolApprovalView } from "@/features/chat/thread/tool-approval-view";

import SubAgentApprovals from "./sub-agent-approvals";

const ALWAYS = /Always allow/u;

const listed = vi.hoisted(() => {
    return { requests: [] as Record<string, unknown>[] };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (_count: number, forms: { other: string }) => forms.other };
});
vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: { cut: [], requests: listed.requests }, isError: false, isPending: false };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                sub_agents: {
                    functions: {
                        listSubAgentApprovals: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/chat/thread/ask-user-prompt", () => {
    return { AskUserCard: () => null };
});
// The card sends the answer; what is drawn is the real view, given what the card was given.
vi.mock("@/features/chat/thread/tool-approval", () => {
    return {
        ToolApprovalCard: (props: ComponentProps<typeof ToolApprovalView>) => (
            <ToolApprovalView {...props} disabled={false} onRespond={() => {}} submitted={null} />
        ),
    };
});

const request = (extra: Record<string, unknown>) => {
    return {
        alwaysRefused: false,
        approvalId: "approval-1",
        childThreadId: "child-1",
        hidesText: false,
        input: JSON.stringify({ content: "\u{FEFF}hello", path: "a.txt" }, null, 2),
        omittedCharacters: 0,
        othersOpen: 0,
        question: null,
        runId: "run-1",
        server: null,
        skillSlug: null,
        toolName: "fs_write",
        ...extra,
    };
};

const show = (extra: Record<string, unknown>) => {
    listed.requests = [request(extra)];
    render(<SubAgentApprovals composerThreadId={undefined} parentThreadId="parent-1" runId="run-1" />);
};

afterEach(() => {
    cleanup();
});

describe("a sub-agent's request", () => {
    it("shows no warning for a computer's file write that the server says hides nothing, and offers Always allow", () => {
        show({ hidesText: false, server: "My laptop" });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
    });

    it("warns for a server's tool of the same name when the server says its arguments hide text, and offers no Always allow", () => {
        show({ hidesText: true, server: "Files" });

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.queryByRole("button", { name: ALWAYS })).toBeNull();
    });
});
