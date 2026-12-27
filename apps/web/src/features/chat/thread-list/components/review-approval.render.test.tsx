// @vitest-environment jsdom

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ANSWER_UNDO_MS, clearAnswers, pendingAnswersNow, scheduleAnswer, setAnswerSender } from "../lib/pending-answers";
import ReviewApproval from "./review-approval";

const SUMMARY_FILE = /summary\.md/u;
const ALWAYS_ALLOW = /Always allow/u;
const ALLOW_FOR = /Allow for/u;
const APPROVE = /Approve/u;
const ANSWERED_OR_CHANGED = /answered or has changed/u;

type Answer = { complete: boolean; requests: Record<string, unknown>[]; status: string } | undefined;

/** What `getOpenApprovals` says (undefined: not answered yet), and how often the popover asked. */
const read = vi.hoisted(() => {
    return { answer: undefined as Answer, asked: 0, failed: false };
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
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useQuery: () => {
            read.asked += 1;

            return { data: read.answer, isError: read.failed, isPending: read.answer === undefined && !read.failed };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children: unknown }) => <a href="/chat/thread-1">{children as string}</a> };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    open_approvals: {
                        getOpenApprovals: {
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
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } } };
        },
    };
});
vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return {
        useOpenChatLinkProps: () => () => {
            return { onClick: () => {} };
        },
    };
});

const plain = {
    answerable: true,
    approvalId: "approval-1",
    hidesText: false,
    input: JSON.stringify({ path: "reports/summary.md" }, null, 2),
    server: "Files",
    tool: "write_file",
};

const openPopover = () => {
    fireEvent.click(screen.getByRole("button", { name: "Review, Plan" }));
};

beforeEach(() => {
    read.answer = { complete: true, requests: [plain], status: "ok" };
    read.asked = 0;
    read.failed = false;
});

afterEach(() => {
    clearAnswers();
    cleanup();
});

describe("Review, in the row of a chat that waits for an approval", () => {
    it("asks for the open requests only when it opens", () => {
        render(<ReviewApproval threadId="thread-1" title="Plan" />);

        expect(read.asked).toBe(0);

        openPopover();

        expect(read.asked).toBeGreaterThan(0);
    });

    it("keeps Approve and Deny disabled until the request is on screen, and then shows the tool, its server and its arguments", () => {
        read.answer = undefined;
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", true);
        expect(screen.getByRole("button", { name: "Deny" })).toHaveProperty("disabled", true);

        cleanup();
        read.answer = { complete: true, requests: [plain], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByText('Allow "write_file" from Files?')).toBeTruthy();
        expect(screen.getByText(SUMMARY_FILE).textContent).toContain("reports/summary.md");
        expect(screen.getByRole("button", { name: "Approve write_file once" })).toHaveProperty("disabled", false);
        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.queryByRole("button", { name: ALLOW_FOR })).toBeNull();
    });

    it("warns when the server says the arguments hide text, which their printed JSON does not show", () => {
        read.answer = { complete: true, requests: [{ ...plain, hidesText: true, input: JSON.stringify({ command: "ls\r" }, null, 2) }], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.getByRole("button", { name: "Approve write_file once" })).toBeTruthy();
    });

    it("reads the arguments itself when an older backend sends no verdict, and warns for a direction override", () => {
        const older = {
            answerable: true,
            approvalId: "approval-1",
            input: JSON.stringify({ path: "b\u{202E}.txt" }, null, 2),
            server: "Files",
            tool: "write_file",
        };

        read.answer = { complete: true, requests: [older], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
    });

    it("waits after Approve, with an Undo, and Undo brings the button back with nothing answered", () => {
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();
        fireEvent.click(screen.getByRole("button", { name: "Approve write_file once" }));

        expect(screen.getByText("Approving…")).toBeTruthy();
        expect(Object.values(pendingAnswersNow())).toHaveLength(1);

        fireEvent.click(screen.getByRole("button", { name: "Undo, Plan" }));

        expect(screen.getByRole("button", { name: "Review, Plan" })).toBeTruthy();
        expect(pendingAnswersNow()).toStrictEqual({});
    });

    it("moves keyboard focus to Undo after an answer, and takes none when the row mounts again during the wait", () => {
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();
        fireEvent.click(screen.getByRole("button", { name: "Approve write_file once" }));

        // eslint-disable-next-line testing-library/no-node-access -- where the keyboard is, is what this asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Undo, Plan" }));

        cleanup();
        render(
            <>
                <input aria-label="Message" />
                <ReviewApproval threadId="thread-1" title="Plan" />
            </>,
        );

        expect(screen.getByRole("button", { name: "Undo, Plan" })).toBeTruthy();
        // eslint-disable-next-line testing-library/no-node-access -- where the keyboard is, is what this asserts
        expect(document.activeElement).toBe(document.body);
    });

    it("keeps the keyboard in the sidebar when the wait ends on a focused Undo, so a late Enter answers nothing else", async () => {
        vi.useFakeTimers();

        try {
            setAnswerSender(async () => await new Promise<void>(() => {}));
            render(
                <div data-focus-area="sidebar" data-testid="sidebar">
                    <ReviewApproval threadId="thread-1" title="Plan" />
                </div>,
            );
            openPopover();
            fireEvent.click(screen.getByRole("button", { name: "Approve write_file once" }));
            await act(async () => {
                await vi.advanceTimersByTimeAsync(ANSWER_UNDO_MS);
            });

            expect(screen.queryByRole("button", { name: "Undo, Plan" })).toBeNull();
            // eslint-disable-next-line testing-library/no-node-access -- where the keyboard is, is what this asserts
            expect(document.activeElement).toBe(screen.getByTestId("sidebar"));
        } finally {
            setAnswerSender(undefined);
            vi.useRealTimers();
        }
    });

    it("says that nothing is open here while another chat's answer waits", () => {
        scheduleAnswer({ approvalId: "approval-9", decision: "approve", threadId: "thread-9", userId: "user-1" });
        read.answer = { complete: true, requests: [], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByText(ANSWERED_OR_CHANGED)).toBeTruthy();
    });

    it("warns that the first answer may leave the other requests unanswerable, only when there are others", () => {
        const note = "Your first answer continues the chat. After that, you may not be able to answer the other requests.";

        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.queryByText(note)).toBeNull();

        cleanup();
        read.answer = { complete: true, requests: [plain, { ...plain, approvalId: "approval-2", tool: "read_file" }], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByText(note)).toBeTruthy();
    });

    it("offers no answer for a request only the chat can show, and says so", () => {
        read.answer = { complete: true, requests: [{ answerable: false, approvalId: "approval-2" }], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
        expect(screen.getByText("This request can only be answered in the chat.")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open chat" })).toBeTruthy();
    });

    it("says a request was answered or has changed when none is open, and offers the chat", () => {
        read.answer = { complete: true, requests: [], status: "ok" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByText(ANSWERED_OR_CHANGED)).toBeTruthy();
        expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
        expect(screen.getByRole("link", { name: "Open chat" })).toBeTruthy();
    });

    it("sends the person to the chat for a locked chat and for a read that failed", () => {
        read.answer = { complete: true, requests: [], status: "locked" };
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByText("Open the chat to answer this request there.")).toBeTruthy();

        cleanup();
        read.answer = undefined;
        read.failed = true;
        render(<ReviewApproval threadId="thread-1" title="Plan" />);
        openPopover();

        expect(screen.getByRole("alert").textContent).toContain("Could not load this request");
        expect(screen.queryByRole("button", { name: APPROVE })).toBeNull();
    });
});
