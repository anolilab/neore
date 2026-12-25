// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other, value }: { other: string; value: number }) => `${String(value)}${other.slice(1)}`,
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) => {
                    if (typeof strings === "string") {
                        return strings;
                    }

                    return strings.map((chunk, index) => `${chunk}${String(values[index] ?? "")}`).join("");
                },
            };
        },
    };
});

const state = vi.hoisted(() => {
    return {
        answers: [] as { approvalId: string; decision: string; threadId: string }[],
        failWith: undefined as { data: { code: string } } | undefined,
        flag: true as boolean | undefined,
        pending: false,
        request: null as {
            name: string;
            signedIn: boolean;
            slug: string;
            source: "connector" | "server";
            state: "closed" | "continued" | "declined" | "open";
        } | null,
        reads: [] as unknown[],
        signIns: [] as { slug: string; source?: string }[],
        userId: "owner",
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: () => {
            return {
                isPending: false,
                mutate: (args: { approvalId: string; decision: string; threadId: string }, options: { onError?: (error: unknown) => void }) => {
                    state.answers.push(args);

                    if (state.failWith) {
                        options.onError?.(state.failWith);
                    }
                },
            };
        },
        useQuery: (options: { args: unknown }) => {
            state.reads.push(options.args);

            return typeof options.args === "symbol" ? { data: undefined, isPending: true } : { data: state.request, isPending: state.pending };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: state.userId } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { userId: "owner" }, threadId: "thread-1" };
        },
    };
});
vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            return { isChecking: state.flag === undefined, isOn: state.flag === true };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    connector_sign_in_request: {
                        getConnectorSignInRequest: {
                            queryOptions: (args: unknown) => {
                                return { args };
                            },
                        },
                    },
                    tool_permissions: {
                        respondToToolApproval: {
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
vi.mock("./use-connector-sign-in", () => {
    return {
        useConnectorSignIn: () => {
            return {
                dialog: null,
                signIn: ({ slug, source }: { slug: string; source?: string }) => {
                    state.signIns.push({ slug, source });
                },
                startingKey: undefined,
            };
        },
    };
});
const shown = vi.hoisted(() => [] as unknown[]);

vi.mock("@/lib/toast", () => {
    return {
        showError: (error: unknown) => {
            shown.push(error);
        },
    };
});

const { default: ToolApproval } = await import("./tool-approval");

const APPROVAL_ANSWERS = /Approve|Always allow|for 1 hour/u;

const part = { approval: { id: "approval-1" }, input: {}, state: "approval-requested", type: "tool-mcp_Notion__search" } as unknown as ToolPart;

beforeEach(() => {
    state.answers.length = 0;
    state.failWith = undefined;
    state.flag = true;
    state.pending = false;
    state.reads.length = 0;
    state.request = { name: "Notion", signedIn: false, slug: "notion", source: "connector", state: "open" };
    state.signIns.length = 0;
    state.userId = "owner";
    shown.length = 0;
});

describe("a call paused for a connector's sign-in", () => {
    it("is shown as the connector needing a sign-in, with Sign in and Continue without it, and none of the approval answers", () => {
        render(<ToolApproval part={part} />);

        expect(screen.getByRole("group", { name: "Notion needs you to sign in again" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Sign in, Notion" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Continue without it, Notion" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: APPROVAL_ANSWERS })).toBeNull();
    });

    it("starts the connector's sign-in from the button", () => {
        render(<ToolApproval part={part} />);
        fireEvent.click(screen.getByRole("button", { name: "Sign in, Notion" }));

        expect(state.signIns).toStrictEqual([{ slug: "notion", source: "connector" }]);
        expect(state.answers).toHaveLength(0);
    });

    it("is the same card for a server the person added, signed in to as a server", () => {
        state.request = { name: "Our wiki", signedIn: false, slug: "Our wiki", source: "server", state: "open" };
        render(<ToolApproval part={part} />);
        fireEvent.click(screen.getByRole("button", { name: "Sign in, Our wiki" }));

        expect(state.signIns).toStrictEqual([{ slug: "Our wiki", source: "server" }]);
    });

    it("turns to Continue once the connector reads as signed in, and Continue approves once", () => {
        state.request = { name: "Notion", signedIn: true, slug: "notion", source: "connector", state: "open" };
        render(<ToolApproval part={part} />);

        expect(screen.queryByRole("button", { name: "Sign in, Notion" })).toBeNull();
        expect(screen.getByRole("status").textContent).toContain("Signed in. Continue when you are ready");

        fireEvent.click(screen.getByRole("button", { name: "Continue, Notion" }));

        expect(state.answers).toStrictEqual([{ approvalId: "approval-1", decision: "approve", threadId: "thread-1" }]);
        expect(screen.getByRole("status").textContent).toContain("Signed in. Continuing");
    });

    it("denies on Continue without it, with the connector still signed out", () => {
        render(<ToolApproval part={part} />);
        fireEvent.click(screen.getByRole("button", { name: "Continue without it, Notion" }));

        expect(state.answers).toStrictEqual([{ approvalId: "approval-1", decision: "deny", threadId: "thread-1" }]);
        expect(screen.getByRole("status").textContent).toContain("Continuing without Notion");
    });

    it("says why when the server still reads the connector as signed out, and offers the answer again", () => {
        state.request = { name: "Notion", signedIn: true, slug: "notion", source: "connector", state: "open" };
        state.failWith = { data: { code: "CONNECTOR_STILL_SIGNED_OUT" } };
        render(<ToolApproval part={part} />);
        fireEvent.click(screen.getByRole("button", { name: "Continue, Notion" }));

        expect(shown).toStrictEqual(["Sign in to Notion first, then continue."]);
        expect((screen.getByRole("button", { name: "Continue, Notion" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("closes the card when an answer is refused because the request was closed with its reply", () => {
        state.failWith = { data: { code: "TOOL_REQUEST_ABANDONED" } };
        render(<ToolApproval part={part} />);
        fireEvent.click(screen.getByRole("button", { name: "Continue without it, Notion" }));

        expect(screen.queryByRole("button", { name: "Continue without it, Notion" })).toBeNull();
        expect(screen.getByRole("status").textContent).toContain("closed");
    });

    it.each([
        ["continued", "Signed in. Continuing"],
        ["declined", "Continuing without Notion"],
        ["closed", "This request was closed"],
    ] as const)("keeps saying what happened once the request is %s, and never becomes the plain approval", (requestState, text) => {
        state.request = { name: "Notion", signedIn: true, slug: "notion", source: "connector", state: requestState };
        render(<ToolApproval part={part} />);

        expect(screen.getByRole("status").textContent).toContain(text);
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows nothing while the server has not yet said which kind of request it is", () => {
        state.pending = true;
        const { container } = render(<ToolApproval part={part} />);

        expect(container.textContent).toBe("");
    });
});

describe("a call that is not a sign-in request", () => {
    it("keeps the plain approval when the server says it is not one", () => {
        state.request = null;
        render(<ToolApproval part={part} />);

        expect(screen.getByRole("button", { name: "Approve search once" })).toBeTruthy();
    });

    it("keeps the plain approval, and reads nothing, with the rollout flag off", () => {
        state.flag = false;
        render(<ToolApproval part={part} />);

        expect(screen.getByRole("button", { name: "Approve search once" })).toBeTruthy();
        expect(state.reads.every((args) => typeof args === "symbol")).toBe(true);
    });

    it("shows the owner no buttons while the answer about the rollout flag is still out, and reads nothing", () => {
        state.flag = undefined;
        render(<ToolApproval part={part} />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(state.reads.every((args) => typeof args === "symbol")).toBe(true);
    });

    it("shows a reader who is not the owner the plain read-only card, and reads nothing", () => {
        state.userId = "someone-else";
        render(<ToolApproval part={part} />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(state.reads.every((args) => typeof args === "symbol")).toBe(true);
    });

    it("never shows an MCP approval's buttons for a built-in tool", () => {
        render(<ToolApproval part={{ ...part, type: "tool-webSearch" } as unknown as ToolPart} />);

        expect(screen.getByRole("button", { name: "Approve webSearch once" })).toBeTruthy();
        expect(state.reads).toHaveLength(0);
    });
});
