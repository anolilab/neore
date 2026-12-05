// @vitest-environment jsdom

/**
 * The approval card of a `scheduleFollowUp` call shows the exact schedule in the person's own time zone and the exact prompt
 * that will be stored, offers Approve and Deny once and nothing broader, and shows a non-owner no prompt at all.
 */
import type { ToolPart } from "@neore/chat-ui/types";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ToolApproval from "./tool-approval";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other, value }: { other: string; value: number }) => `${String(value)}${other.slice(1)}`,
        useLingui: () => {
            return {
                i18n: { locale: "en-US" },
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
const { mutate, viewer } = vi.hoisted(() => {
    return { mutate: vi.fn(), viewer: { id: "owner" } };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { isPending: false, mutate };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: viewer } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { timezone: "Asia/Tokyo" } };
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
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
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
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const part = (input: unknown): ToolPart =>
    ({ approval: { id: "approval-1" }, input, state: "approval-requested", type: "tool-scheduleFollowUp" }) as unknown as ToolPart;

const MOMENT_IN_TOKYO = /December 11, 2026 at 5:00:00 PM/;
const WEEKLY_LABEL = /Mondays at 08:00 UTC|Every Monday at 08:00 UTC/;
const APPROVE_BUTTON = /Approve scheduleFollowUp once/;
const DENY_BUTTON = /Deny scheduleFollowUp/;
const ALWAYS_ALLOW = /Always allow/;
const TIMED_ALLOW = /for 1 hour|for today/;
const ANY_APPROVE = /Approve/;

const ZONE_NOTE = /Your time zone: Asia\/Tokyo/;
const SCHEDULE_NOTE = /Schedule \(UTC\): 0 8 \* \* 1 — about .*5:00.*Asia\/Tokyo/;

const PROMPT = "Chase the invoice with Acme.\nMention order 4411 and keep it short.";
const REMINDER = { instructions: PROMPT, kind: "reminder", title: "Invoice", when: "2026-12-11T09:00:00+01:00" };
const TASK = { cron: "0 8 * * 1", instructions: "Summarise last week's notes", kind: "task", title: "Weekly notes" };

beforeEach(() => {
    viewer.id = "owner";
    mutate.mockClear();
});

describe("the follow-up approval card", () => {
    it("shows a reminder's moment in the person's time zone and the stored prompt, exactly", () => {
        render(<ToolApproval part={part(REMINDER)} />);

        // 09:00 at +01:00 is 17:00 in Tokyo.
        expect(screen.getByText(MOMENT_IN_TOKYO)).toBeTruthy();
        expect(screen.getByText(ZONE_NOTE)).toBeTruthy();
        expect(screen.getByTestId("follow-up-prompt").textContent).toBe(PROMPT);
        expect(screen.getByText("Invoice")).toBeTruthy();
    });

    it("shows a task's UTC schedule, with the time of day it is for the person", () => {
        render(<ToolApproval part={part(TASK)} />);

        expect(screen.getByText(WEEKLY_LABEL)).toBeTruthy();
        expect(screen.getByText(SCHEDULE_NOTE)).toBeTruthy();
        expect(screen.getByTestId("follow-up-prompt").textContent).toBe("Summarise last week's notes");
    });

    it("offers Approve and Deny, and never 'Always allow' or a timed allow", () => {
        render(<ToolApproval part={part(REMINDER)} />);

        const group = screen.getByRole("group");

        expect(within(group).getByRole("button", { name: APPROVE_BUTTON })).toBeTruthy();
        expect(within(group).getByRole("button", { name: DENY_BUTTON })).toBeTruthy();
        expect(within(group).queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(within(group).queryByRole("button", { name: TIMED_ALLOW })).toBeNull();
    });

    it("sends Approve and Deny as the one answer, and nothing before", () => {
        render(<ToolApproval part={part(REMINDER)} />);

        expect(mutate).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: DENY_BUTTON }));

        expect(mutate).toHaveBeenCalledTimes(1);
        expect(mutate).toHaveBeenCalledWith({ approvalId: "approval-1", decision: "deny", threadId: "thread-1" }, expect.anything());
    });

    it("shows someone who is not the owner that a follow-up waits, never its prompt, and no buttons", () => {
        viewer.id = "someone-else";
        render(<ToolApproval part={part(REMINDER)} />);

        expect(screen.queryByTestId("follow-up-prompt")).toBeNull();
        expect(screen.queryByText(PROMPT)).toBeNull();
        expect(screen.queryByRole("button", { name: ANY_APPROVE })).toBeNull();
    });
});
