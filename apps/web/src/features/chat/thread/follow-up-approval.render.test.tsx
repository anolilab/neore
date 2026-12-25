// @vitest-environment jsdom

/**
 * The approval card of a `scheduleFollowUp` call shows the exact schedule in the person's own time zone and the exact prompt
 * that will be stored, offers Approve and Deny once and nothing broader, and shows a non-owner no prompt at all.
 */
import { FOLLOW_UP_MIN_AHEAD_MS } from "@neore/backend/follow-up-time";
import type { ToolPart } from "@neore/chat-ui/types";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
const { mutate, refetchSettings, settings, viewer } = vi.hoisted(() => {
    return {
        mutate: vi.fn(),
        // A refetch answers with a promise, as the query's own does.
        refetchSettings: vi.fn(async () => await {}),
        // What `useUserSettings` answers: `loaded: false` is a query that has not resolved, `data` the row (null: none yet saved), `error` one that failed.
        settings: { data: { timezone: "Asia/Tokyo" } as { timezone?: string } | null, error: undefined as Error | undefined, loaded: true },
        viewer: { id: "owner" },
    };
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
            return {
                data: settings.loaded ? settings.data : undefined,
                error: settings.error ?? null,
                isError: settings.error !== undefined,
                isSuccess: settings.loaded,
                refetch: refetchSettings,
            };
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
const WEEKLY_LABEL = /Every Monday at 08:00 \(UTC\)/;
const APPROVE_BUTTON = /Approve scheduleFollowUp once/;
const DENY_BUTTON = /Deny scheduleFollowUp/;
const ALWAYS_ALLOW = /Always allow/;
const TIMED_ALLOW = /for 1 hour|for today/;
const ANY_APPROVE = /Approve/;

const ZONE_NOTE = /Your time zone: Asia\/Tokyo/;
const SCHEDULE_NOTE = /Schedule \(UTC\): 0 8 \* \* 1/;
const NEXT_RUN_BERLIN_SCHEDULE_IN_TOKYO = /Next run for you: Monday, December 7, 2026 at 4:00:00 PM/;
const NEXT_RUN_IN_TOKYO = /Next run for you: Monday, December 7, 2026 at 5:00:00 PM/;
const NEXT_RUN_IN_BERLIN = /Next run for you: Tuesday, December 8, 2026 at 12:00:00 AM/;
const NEXT_RUN_IN_LOS_ANGELES = /Next run for you: Sunday, December 6, 2026 at 5:00:00 PM/;
const NEXT_RUN_FOR_WEEKDAY_LIST = /Next run for you: Monday, December 7, 2026 at 6:00:00 PM/;
const NEXT_RUN_FOR_STEP = /Next run for you: Thursday, December 3, 2026 at 3:00:00 AM/;
const UNREADABLE_SCHEDULE = /could not be worked out/;
const FIRST_RUN_DEC_2 = /Next run for you: Wednesday, December 2, 2026 at 6:00:00 PM/;
const NEXT_RUN_DEC_3 = /Next run for you: Thursday, December 3, 2026 at 6:00:00 PM/;
const NEXT_RUN_DEC_4 = /Next run for you: Friday, December 4, 2026 at 6:00:00 PM/;
const TOO_CLOSE = /too close to set up now/;
const LOADING_ZONE = /Loading your time zone/;
const STORED_SECOND = /December 11, 2026 at 5:00:01 PM/;
const TRY_AGAIN = /Try again/;

const PROMPT = "Chase the invoice with Acme.\nMention order 4411 and keep it short.";
const FRACTIONAL_REMINDER = { instructions: PROMPT, kind: "reminder", title: "Invoice", when: "2026-12-11T09:00:00.9999+01:00" };
const REMINDER = { instructions: PROMPT, kind: "reminder", title: "Invoice", when: "2026-12-11T09:00:00+01:00" };
const TASK = { cron: "0 8 * * 1", instructions: "Summarise last week's notes", kind: "task", title: "Weekly notes" };

beforeEach(() => {
    // Every test runs on one clock: the fixed `when` of the fixtures must stay in the future whatever day the suite runs.
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
    viewer.id = "owner";
    settings.data = { timezone: "Asia/Tokyo" };
    settings.loaded = true;
    settings.error = undefined;
    mutate.mockClear();
    refetchSettings.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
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

    it("shows a task's UTC schedule and the next run in the person's zone, with its weekday", () => {
        // A Wednesday. Monday 08:00 UTC is Monday 17:00 in Tokyo.
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
        render(<ToolApproval part={part(TASK)} />);

        expect(screen.getByText(WEEKLY_LABEL)).toBeTruthy();
        expect(screen.getByText(SCHEDULE_NOTE)).toBeTruthy();
        expect(screen.getByText(NEXT_RUN_IN_TOKYO)).toBeTruthy();
        expect(screen.getByTestId("follow-up-prompt").textContent).toBe("Summarise last week's notes");
    });

    it("names the zone's own weekday when the UTC time crosses its midnight: Monday 23:00 UTC is Tuesday in Berlin", () => {
        settings.data = { timezone: "Europe/Berlin" };
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
        render(<ToolApproval part={part({ ...TASK, cron: "0 23 * * 1" })} />);

        expect(screen.getByText(NEXT_RUN_IN_BERLIN)).toBeTruthy();
    });

    it("names the zone's own weekday for a zone behind UTC: Monday 01:00 UTC is Sunday in Los Angeles", () => {
        settings.data = { timezone: "America/Los_Angeles" };
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
        render(<ToolApproval part={part({ ...TASK, cron: "0 1 * * 1" })} />);

        expect(screen.getByText(NEXT_RUN_IN_LOS_ANGELES)).toBeTruthy();
    });

    it("reads the schedule in the zone the proposal names, and shows the run in the person's", () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
        render(<ToolApproval part={part({ ...TASK, timezone: "Europe/Berlin" })} />);

        expect(screen.getByText("Every Monday at 08:00 (Europe/Berlin)")).toBeTruthy();
        expect(screen.getByText("Schedule (Europe/Berlin): 0 8 * * 1")).toBeTruthy();
        // Monday 08:00 in Berlin is 07:00 UTC, 16:00 in Tokyo.
        expect(screen.getByText(NEXT_RUN_BERLIN_SCHEDULE_IN_TOKYO)).toBeTruthy();
    });

    it("shows the next run of a list of weekdays and of a step, and keeps Approve enabled", () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });

        const { unmount } = render(<ToolApproval part={part({ ...TASK, cron: "0 9 * * 1,3" })} />);

        // Monday 09:00 UTC is Monday 18:00 in Tokyo.
        expect(screen.getByText(NEXT_RUN_FOR_WEEKDAY_LIST)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
        unmount();

        render(<ToolApproval part={part({ ...TASK, cron: "0 */6 * * *" })} />);

        // The next six-hourly run is 18:00 UTC, which is 03:00 the next day in Tokyo.
        expect(screen.getByText(NEXT_RUN_FOR_STEP)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("withholds Approve for a schedule whose next run cannot be worked out, and says so, with Deny still available", () => {
        render(<ToolApproval part={part({ ...TASK, cron: "0 0 30 2 *" })} />);

        expect(screen.getByText(UNREADABLE_SCHEDULE)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole("button", { name: DENY_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("withholds Approve for a reminder whose time cannot be read", () => {
        render(<ToolApproval part={part({ ...REMINDER, when: "soon" })} />);

        expect(screen.getByText(UNREADABLE_SCHEDULE)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(true);
    });

    describe("a card left open while its first run changes", () => {
        // Daily at 09:00 UTC is 18:00 in Tokyo. A run closer than the backend's minimum interval (15 minutes) is skipped when the task is
        // made, so at 08:30 UTC the first run is that day's 09:00 and from 08:45 on it is the next day's.
        const DAILY = { ...TASK, cron: "0 9 * * *" };
        const OPENED_AT = Date.UTC(2026, 11, 2, 8, 30);

        it("shows the first run the backend would set: a run under its minimum interval away is skipped for the next one", () => {
            vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 8, 44) });

            const { unmount } = render(<ToolApproval part={part(DAILY)} />);

            // 16 minutes ahead: today's run.
            expect(screen.getByText(FIRST_RUN_DEC_2)).toBeTruthy();
            unmount();

            vi.setSystemTime(Date.UTC(2026, 11, 2, 8, 50));
            render(<ToolApproval part={part(DAILY)} />);

            // 10 minutes ahead: creation would skip it, so the card shows tomorrow's.
            expect(screen.queryByText(FIRST_RUN_DEC_2)).toBeNull();
            expect(screen.getByText(NEXT_RUN_DEC_3)).toBeTruthy();
        });

        it("shows the next run once the shown one comes within the minimum interval, without the person doing anything", () => {
            vi.useFakeTimers({ now: OPENED_AT });
            render(<ToolApproval part={part(DAILY)} />);

            expect(screen.getByText(FIRST_RUN_DEC_2)).toBeTruthy();

            act(() => {
                vi.advanceTimersByTime(14 * 60_000);
            });

            // 08:44: still 16 minutes ahead.
            expect(screen.getByText(FIRST_RUN_DEC_2)).toBeTruthy();

            // The timer is capped at ten minutes and re-armed after each refresh, so the one set for the cutoff fires within a few more.
            act(() => {
                vi.advanceTimersByTime(8 * 60_000);
            });

            // 08:52: creation would now set tomorrow's.
            expect(screen.queryByText(FIRST_RUN_DEC_2)).toBeNull();
            expect(screen.getByText(NEXT_RUN_DEC_3)).toBeTruthy();

            // A day on, within the interval of the next one too (the timer is re-armed after each refresh, so one tick later it shows).
            vi.setSystemTime(Date.UTC(2026, 11, 3, 9, 5));
            act(() => {
                vi.advanceTimersByTime(10 * 60_000);
            });

            expect(screen.getByText(NEXT_RUN_DEC_4)).toBeTruthy();
        });

        it("refreshes when the tab becomes visible again, even if its timers were held back while hidden", () => {
            vi.useFakeTimers({ now: OPENED_AT });
            render(<ToolApproval part={part(DAILY)} />);

            // The system clock moved on while the tab was in the background and no timer ran.
            vi.setSystemTime(Date.UTC(2026, 11, 2, 9, 30));
            act(() => {
                document.dispatchEvent(new Event("visibilitychange"));
            });

            expect(screen.getByText(NEXT_RUN_DEC_3)).toBeTruthy();
        });

        it("does not send an approval of a first run that changed since it was shown: it refreshes the card and waits for another click", () => {
            vi.useFakeTimers({ now: OPENED_AT });
            render(<ToolApproval part={part(DAILY)} />);

            // The shown run came within the minimum interval with no timer having fired yet: 08:50 is 10 minutes before 09:00.
            vi.setSystemTime(Date.UTC(2026, 11, 2, 8, 50));
            fireEvent.click(screen.getByRole("button", { name: APPROVE_BUTTON }));

            expect(mutate).not.toHaveBeenCalled();
            expect(screen.getByText(NEXT_RUN_DEC_3)).toBeTruthy();

            fireEvent.click(screen.getByRole("button", { name: APPROVE_BUTTON }));

            expect(mutate).toHaveBeenCalledTimes(1);
        });

        it("does not send an approval of a first run that has passed either", () => {
            vi.useFakeTimers({ now: OPENED_AT });
            render(<ToolApproval part={part(DAILY)} />);

            vi.setSystemTime(Date.UTC(2026, 11, 2, 9, 0, 5));
            fireEvent.click(screen.getByRole("button", { name: APPROVE_BUTTON }));

            expect(mutate).not.toHaveBeenCalled();
            expect(screen.getByText(NEXT_RUN_DEC_3)).toBeTruthy();
        });
    });

    describe("a reminder card left open as its time draws close", () => {
        const NOW = Date.UTC(2026, 11, 2, 12, 0);
        const reminderAt = (offsetMs: number) => {
            return { ...REMINDER, when: new Date(NOW + offsetMs).toISOString() };
        };
        const approveButton = () => screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement;

        it("holds the backend's own minimum: exactly that far ahead is approvable, a millisecond closer is not", () => {
            const { unmount } = render(<ToolApproval part={part(reminderAt(FOLLOW_UP_MIN_AHEAD_MS))} />);

            expect(approveButton().disabled).toBe(false);
            expect(screen.queryByText(TOO_CLOSE)).toBeNull();
            unmount();

            render(<ToolApproval part={part(reminderAt(FOLLOW_UP_MIN_AHEAD_MS - 1))} />);

            expect(approveButton().disabled).toBe(true);
            expect(screen.getByText(TOO_CLOSE)).toBeTruthy();
        });

        it("disables Approve, with the reason, once the time left is under the minimum, with Deny still available", () => {
            vi.useFakeTimers({ now: NOW });
            render(<ToolApproval part={part(reminderAt(5 * 60_000))} />);

            expect(approveButton().disabled).toBe(false);

            // The timer is set for the moment the reminder gets too close, so no click or visit is needed to see it.
            act(() => {
                vi.advanceTimersByTime(4 * 60_000 + 5000);
            });

            expect(approveButton().disabled).toBe(true);
            expect(screen.getByText(TOO_CLOSE)).toBeTruthy();
            expect((screen.getByRole("button", { name: DENY_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
        });

        it("refreshes when the tab becomes visible, and holds back an Approve pressed after the time got too close", () => {
            vi.useFakeTimers({ now: NOW });
            render(<ToolApproval part={part(reminderAt(5 * 60_000))} />);

            // The clock moved on with every timer held back; the button still looks enabled when it is pressed.
            vi.setSystemTime(NOW + 4 * 60_000 + 30_000);
            fireEvent.click(approveButton());

            expect(mutate).not.toHaveBeenCalled();
            expect(approveButton().disabled).toBe(true);
            expect(screen.getByText(TOO_CLOSE)).toBeTruthy();
        });

        it("still approves a reminder that is far enough away", () => {
            render(<ToolApproval part={part(reminderAt(10 * 60_000))} />);

            fireEvent.click(approveButton());

            expect(mutate).toHaveBeenCalledTimes(1);
        });
    });

    it("shows the stored instant of a reminder whose time has fractions: the shared parser rounds 09:00:00.9999 up to the next second", () => {
        render(<ToolApproval part={part(FRACTIONAL_REMINDER)} />);

        // 09:00:00.9999 at +01:00 is stored as 08:00:01.000 UTC, which is 17:00:01 in Tokyo; a plain `Date.parse` would show second 00.
        expect(screen.getByText(STORED_SECOND)).toBeTruthy();
    });

    it("says the settings could not be loaded when they failed, with a retry, Approve withheld and Deny still available", () => {
        settings.loaded = false;
        settings.error = new Error("Network down");
        render(<ToolApproval part={part(REMINDER)} />);

        expect(screen.getByRole("alert").textContent).toContain("Network down");
        expect(screen.queryByText(LOADING_ZONE)).toBeNull();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole("button", { name: DENY_BUTTON }) as HTMLButtonElement).disabled).toBe(false);

        fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN }));

        expect(refetchSettings).toHaveBeenCalledTimes(1);
    });

    it("keeps the card usable when a refresh of settings that had loaded fails: the zone it holds is still the person's", () => {
        settings.error = new Error("Network down");
        render(<ToolApproval part={part(REMINDER)} />);

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText(ZONE_NOTE)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("keeps Approve disabled, and shows no guessed zone, while the settings that hold the person's zone load", () => {
        settings.loaded = false;
        render(<ToolApproval part={part(REMINDER)} />);

        expect(screen.getByText(LOADING_ZONE)).toBeTruthy();
        expect(screen.queryByText(ZONE_NOTE)).toBeNull();
        expect(screen.queryByText(MOMENT_IN_TOKYO)).toBeNull();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(true);
        // The prompt is still shown, and Deny still works.
        expect(screen.getByTestId("follow-up-prompt").textContent).toBe(PROMPT);
        expect((screen.getByRole("button", { name: DENY_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("enables Approve once the settings have loaded, in the configured zone", () => {
        render(<ToolApproval part={part(REMINDER)} />);

        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
        expect(screen.getByText(MOMENT_IN_TOKYO)).toBeTruthy();
    });

    it("falls back to the browser's zone only for settings that loaded and name none", () => {
        settings.data = null;
        render(<ToolApproval part={part(REMINDER)} />);

        const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;

        expect(screen.getByText(`Your time zone: ${own}`)).toBeTruthy();
        expect((screen.getByRole("button", { name: APPROVE_BUTTON }) as HTMLButtonElement).disabled).toBe(false);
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
