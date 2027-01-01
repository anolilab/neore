// @vitest-environment jsdom

/**
 * The suggested tasks on the tasks page: nothing while there are none, a real Accept and Dismiss button per row named
 * after the suggestion, the matching procedure called with that row's id, announced outcomes, an alert on failure, a decided
 * row leaving the list at once, and focus kept after a row leaves the list.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createRef } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import TaskSuggestions from "./task-suggestions";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: text };
        },
    };
});

/** Any text that names the first account's suggestion. */
const MENTIONS_WEEKLY_NOTES = /Weekly notes/;

/** The signed-in account the list reads; a case switches it. */
const signedIn = vi.hoisted(() => {
    return { userId: "user-a" as string | null };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            // `null` is the session while it reloads: no data.
            return { data: signedIn.userId === null ? null : { user: { id: signedIn.userId } } };
        },
    };
});

const { calls, state } = vi.hoisted(() => {
    return {
        calls: { accept: [] as unknown[], dismiss: [] as unknown[], failList: false, failNext: false, holdNext: null as Promise<void> | null, lists: 0 },
        state: { live: true, rows: [] as { _id: string; cronExpression: string; instructions: string; title: string }[] },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const decide = (kind: "accept" | "dismiss") => async (args: { suggestionId: string }) => {
        calls[kind].push(args);

        if (calls.holdNext) {
            await calls.holdNext;
            calls.holdNext = null;
        }

        if (calls.failNext) {
            calls.failNext = false;
            throw new Error("Suggestion not found");
        }

        // A live list that has not pushed yet keeps answering with the decided row.
        if (state.live) {
            state.rows = state.rows.filter((row) => row._id !== args.suggestionId);
        }
    };

    return {
        useCRPC: () => {
            return {
                tasks: {
                    functions: {
                        getTaskBoard: {
                            queryOptions: () => {
                                return { queryKey: ["getTaskBoard"] };
                            },
                        },
                    },
                    suggestions: {
                        acceptTaskSuggestion: {
                            mutationOptions: (options: { onSettled?: unknown }) => {
                                return { ...options, mutationFn: decide("accept") };
                            },
                        },
                        dismissTaskSuggestion: {
                            mutationOptions: (options: { onSettled?: unknown }) => {
                                return { ...options, mutationFn: decide("dismiss") };
                            },
                        },
                        listTaskSuggestions: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        calls.lists += 1;

                                        if (calls.failList) {
                                            throw new Error("offline");
                                        }

                                        return [...state.rows];
                                    },
                                    queryKey: ["listTaskSuggestions"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const row = (id: string, title: string, cronExpression = "0 9 * * 1") => {
    return { _id: id, cronExpression, instructions: `Do ${title} every week`, title };
};

const mountList = () => {
    const heading = createRef<HTMLHeadingElement>();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    // The board is on the page too: it is cached here so the refresh after Accept can be seen.
    client.setQueryData(["getTaskBoard"], { goals: [], tasks: [] });

    // A function, so a re-render gets a new element: React skips one that is the very same object.
    const page = () => (
        <QueryClientProvider client={client}>
            <h1 ref={heading} tabIndex={-1}>
                Tasks
            </h1>
            <button type="button">New task</button>
            <TaskSuggestions fallbackFocus={heading} />
        </QueryClientProvider>
    );
    const { rerender } = render(page());

    return {
        client,
        /** Renders the same page again, as the app does when the session changes. */
        rerenderPage: () => {
            rerender(page());
        },
    };
};

/** Whether the element holds focus: the focus is what is asserted. */
const hasFocus = (element: HTMLElement): boolean => document.activeElement === element; // eslint-disable-line testing-library/no-node-access

beforeEach(() => {
    calls.accept = [];
    calls.dismiss = [];
    calls.failList = false;
    calls.failNext = false;
    calls.holdNext = null;
    calls.lists = 0;
    state.live = true;
    state.rows = [];
    signedIn.userId = "user-a";
});

describe("TaskSuggestions", () => {
    it("renders nothing when there are no suggestions", async () => {
        mountList();

        // The list was read and came back empty: no heading, no list, no buttons, no live region.
        await waitFor(() => expect(calls.lists).toBeGreaterThan(0));
        await Promise.resolve();

        expect(screen.queryByText("Suggested tasks")).toBeNull();
        expect(screen.queryByRole("list")).toBeNull();
        expect(screen.queryAllByRole("button").map((button) => button.textContent)).toEqual(["New task"]);
        expect(screen.queryByRole("alert")).toBeNull();
        // Only its empty status region stays mounted, so the outcome of a last decision can be announced.
        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("");
    });

    it("shows an alert with a retry when the list cannot be read, and the list once a retry works", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];
        calls.failList = true;
        mountList();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Failed to load the suggested tasks");

        calls.failList = false;
        await user.click(screen.getByRole("button", { name: "Retry" }));

        expect(await screen.findByRole("button", { name: 'Accept "Weekly notes"' })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows each suggestion with its schedule in words and buttons named after it", async () => {
        state.rows = [
            row("s1", "Weekly notes"),
            row("s2", "Morning plants", "30 8 * * 1-5"),
            row("s3", "Odd one", "0 9 1 6 *"),
            row("s4", "Mid month", "0 9 15 * *"),
            row("s5", "Month end", "0 9 31 * *"),
            row("s6", "Twice a month", "0 9 1,15 * *"),
            row("s7", "Office hours", "0 9-17 * * 1-5"),
        ];
        mountList();

        expect(await screen.findByRole("button", { name: 'Accept "Weekly notes"' })).toBeTruthy();
        expect(screen.getByRole("button", { name: 'Dismiss "Weekly notes"' })).toBeTruthy();
        expect(screen.getByRole("button", { name: 'Accept "Morning plants"' })).toBeTruthy();
        expect(screen.getAllByRole("listitem")).toHaveLength(7);
        expect(screen.getByText("On days 1 and 15 of the month at 09:00 (UTC)")).toBeTruthy();
        expect(screen.getByText("Every hour from 09:00 to 17:00 on weekdays (UTC)")).toBeTruthy();
        expect(screen.getByText("Every Monday at 09:00 (UTC)")).toBeTruthy();
        expect(screen.getByText("Weekdays at 08:30 (UTC)")).toBeTruthy();
        expect(screen.getByText("Repeats (0 9 1 6 *, UTC)")).toBeTruthy();
        expect(screen.getByText("Day 15 of every month at 09:00 (UTC)")).toBeTruthy();
        // The scheduler skips a month without the date: the words do not promise a run every month.
        expect(screen.getByText("Day 31 of the months that have one, at 09:00 (UTC)")).toBeTruthy();
    });

    it("clamps long instructions by default, and a button named after the suggestion shows and hides all of them", async () => {
        const user = userEvent.setup();

        const long = `Check the inbox, then ${"summarise every thread and list the follow-ups. ".repeat(40)}Finish.`;

        state.rows = [{ ...row("s1", "Weekly notes"), instructions: long }, row("s2", "Morning plants")];
        mountList();

        const instructions = await screen.findByText(long);

        expect(instructions.className).toContain("line-clamp-2");

        const show = screen.getByRole("button", { name: 'Show all instructions for "Weekly notes"' });

        // A short suggestion is shown whole, wrapped, so it gets no clamp and no toggle.
        expect(screen.queryByRole("button", { name: 'Show all instructions for "Morning plants"' })).toBeNull();
        expect(screen.getByText("Do Morning plants every week").className).not.toContain("line-clamp");
        expect(show.getAttribute("aria-controls")).toBe(instructions.id);
        expect(show.getAttribute("aria-expanded")).toBe("false");

        await user.click(show);

        expect(screen.getByRole("button", { name: 'Show less of the instructions for "Weekly notes"' }).getAttribute("aria-expanded")).toBe("true");

        expect(screen.getByText(long).className).not.toContain("line-clamp");
        expect(screen.getByText(long).className).toContain("whitespace-pre-wrap");
        expect(screen.getByText(long).textContent).toBe(long);

        await user.click(screen.getByRole("button", { name: 'Show less of the instructions for "Weekly notes"' }));

        expect(screen.getByText(long).className).toContain("line-clamp-2");
        expect(screen.getByRole("button", { name: 'Show all instructions for "Weekly notes"' })).toBeTruthy();
    });

    it("takes a decided row off the list at once, and frees the buttons, while the live list has not caught up", async () => {
        const user = userEvent.setup();

        state.live = false;
        state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
        mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));

        await waitFor(() => expect(screen.queryByRole("button", { name: 'Dismiss "Weekly notes"' })).toBeNull());
        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes");

        // Not stuck: the next row can be decided, and the stale list answering again does not bring the first one back.
        const accept = screen.getByRole("button", { name: 'Accept "Morning plants"' });

        expect(accept.getAttribute("aria-disabled")).toBe("false");
        await user.click(accept);
        await waitFor(() => expect(calls.accept).toEqual([{ suggestionId: "s2" }]));
        await waitFor(() => expect(screen.queryByRole("list")).toBeNull());
        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Task created: Morning plants");
    });

    it("calls the accept procedure with the row's id, announces the task and refreshes the board", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
        const { client } = mountList();

        await user.click(await screen.findByRole("button", { name: 'Accept "Morning plants"' }));

        await waitFor(() => expect(calls.accept).toEqual([{ suggestionId: "s2" }]));
        expect(calls.dismiss).toEqual([]);
        await waitFor(() => expect(screen.queryByRole("button", { name: 'Accept "Morning plants"' })).toBeNull());
        const status = await screen.findByRole("status", { name: "Suggestion updates" });

        expect(status.textContent).toBe("Task created: Morning plants");
        await waitFor(() => expect(client.getQueryState(["getTaskBoard"])?.isInvalidated).toBe(true));
    });

    it("calls the dismiss procedure with the row's id, and never accepts", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
        mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));

        await waitFor(() => expect(calls.dismiss).toEqual([{ suggestionId: "s1" }]));
        expect(calls.accept).toEqual([]);
        await waitFor(() => expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes"));
    });

    it("puts focus on the next row when one leaves, and on the page heading when the last one does", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
        mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));
        await waitFor(() => expect(screen.queryByRole("button", { name: 'Dismiss "Weekly notes"' })).toBeNull());
        await waitFor(() => expect(hasFocus(screen.getByRole("listitem"))).toBe(true));

        await user.click(screen.getByRole("button", { name: 'Accept "Morning plants"' }));
        await waitFor(() => expect(screen.queryByRole("list")).toBeNull());
        await waitFor(() => expect(hasFocus(screen.getByRole("heading", { name: "Tasks" }))).toBe(true));
        // The last row's outcome is still announced, with no heading or list left on screen.
        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Task created: Morning plants");
        expect(screen.queryByText("Suggested tasks")).toBeNull();
    });

    it("leaves focus where the person put it when the last row leaves after they moved on", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];

        let release: () => void = () => undefined;

        // The web tsconfig's lib has no `Promise.withResolvers`.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        calls.holdNext = new Promise<void>((resolve) => {
            release = resolve;
        });
        mountList();

        const dismiss = await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' });

        dismiss.focus();
        await user.click(dismiss);
        await waitFor(() => expect(calls.dismiss).toHaveLength(1));

        const elsewhere = screen.getByRole("button", { name: "New task" });

        elsewhere.focus();
        release();

        await waitFor(() => expect(screen.queryByRole("list")).toBeNull());
        expect(hasFocus(elsewhere)).toBe(true);
    });

    describe("when the live list drops a row this view did not decide", () => {
        /** The live list answers without the row, as it does after a decision in another tab. */
        const dropRow = async (client: ReturnType<typeof mountList>["client"], id: string) => {
            state.rows = state.rows.filter((entry) => entry._id !== id);
            await client.invalidateQueries({ queryKey: ["listTaskSuggestions"] });
        };

        it("moves focus to the next row when the row that held it is dropped", async () => {
            state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants"), row("s3", "Odd one")];
            const { client } = mountList();

            const held = await screen.findByRole("button", { name: 'Accept "Morning plants"' });

            held.focus();
            await dropRow(client, "s2");

            await waitFor(() => expect(screen.queryByRole("button", { name: 'Accept "Morning plants"' })).toBeNull());
            await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => hasFocus(item))).toEqual([false, true]));
            expect(screen.getAllByRole("listitem")[1]?.textContent).toContain("Odd one");
        });

        it("moves focus to the previous row when the last row that held it is dropped, then to the heading when none is left", async () => {
            state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
            const { client } = mountList();

            const held = await screen.findByRole("button", { name: 'Dismiss "Morning plants"' });

            held.focus();
            await dropRow(client, "s2");

            await waitFor(() => expect(hasFocus(screen.getByRole("listitem"))).toBe(true));
            expect(screen.getByRole("listitem").textContent).toContain("Weekly notes");

            screen.getByRole("button", { name: 'Dismiss "Weekly notes"' }).focus();
            await dropRow(client, "s1");

            await waitFor(() => expect(hasFocus(screen.getByRole("heading", { name: "Tasks" }))).toBe(true));
        });

        it("leaves focus alone when it was outside the list", async () => {
            state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
            const { client } = mountList();

            await screen.findByRole("button", { name: 'Accept "Weekly notes"' });
            screen.getByRole("button", { name: "New task" }).focus();
            await dropRow(client, "s1");

            await waitFor(() => expect(screen.queryByRole("button", { name: 'Accept "Weekly notes"' })).toBeNull());
            expect(hasFocus(screen.getByRole("button", { name: "New task" }))).toBe(true);
        });

        it("leaves focus alone when the person moved on from the row before it was dropped", async () => {
            state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];
            const { client } = mountList();

            const held = await screen.findByRole("button", { name: 'Accept "Weekly notes"' });

            held.focus();
            screen.getByRole("button", { name: "New task" }).focus();
            await dropRow(client, "s1");

            await waitFor(() => expect(screen.queryByRole("button", { name: 'Accept "Weekly notes"' })).toBeNull());
            expect(hasFocus(screen.getByRole("button", { name: "New task" }))).toBe(true);
        });
    });

    it("shows nothing of the last account's decisions after an account switch", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];
        const { rerenderPage } = mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));
        await waitFor(() => expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes"));

        // The sidebar switches the account; the tasks page stays mounted.
        signedIn.userId = "user-b";
        rerenderPage();

        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("");
        expect(screen.queryByText(MENTIONS_WEEKLY_NOTES)).toBeNull();
    });

    it("keeps a pending decision while the same account's session reloads", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes"), row("s2", "Morning plants")];

        let release: () => void = () => undefined;

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        calls.holdNext = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { rerenderPage } = mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));
        await waitFor(() => expect(calls.dismiss).toHaveLength(1));
        expect(screen.getByRole("button", { name: 'Accept "Morning plants"' }).getAttribute("aria-disabled")).toBe("true");

        // A failed account switch clears the session for a moment, then the same account is back.
        signedIn.userId = null;
        rerenderPage();
        signedIn.userId = "user-a";
        rerenderPage();

        expect(screen.getByRole("button", { name: 'Accept "Morning plants"' }).getAttribute("aria-disabled")).toBe("true");

        // The busy list refuses a second decision, so the same one cannot be submitted twice.
        await user.click(screen.getByRole("button", { name: 'Dismiss "Weekly notes"' }));
        expect(calls.dismiss).toHaveLength(1);

        release();
        await waitFor(() => expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes"));
    });

    it("keeps the last outcome while the same account's session reloads, and clears it for a different account after that", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];
        const { rerenderPage } = mountList();

        await user.click(await screen.findByRole("button", { name: 'Dismiss "Weekly notes"' }));
        await waitFor(() => expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes"));

        signedIn.userId = null;
        rerenderPage();
        signedIn.userId = "user-a";
        rerenderPage();

        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("Suggestion dismissed: Weekly notes");

        // A different account arriving after a reload is still a switch.
        signedIn.userId = null;
        rerenderPage();
        signedIn.userId = "user-b";
        rerenderPage();

        expect(screen.getByRole("status", { name: "Suggestion updates" }).textContent).toBe("");
    });

    it("clears a failure alert after an account switch", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];
        calls.failNext = true;
        const { rerenderPage } = mountList();

        await user.click(await screen.findByRole("button", { name: 'Accept "Weekly notes"' }));
        await screen.findByRole("alert");

        signedIn.userId = "user-b";
        rerenderPage();

        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows an alert, keeps the row and leaves focus on its button when the call fails", async () => {
        const user = userEvent.setup();

        state.rows = [row("s1", "Weekly notes")];
        calls.failNext = true;
        mountList();

        const accept = await screen.findByRole("button", { name: 'Accept "Weekly notes"' });

        accept.focus();
        await user.click(accept);

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Failed to create the task");
        expect(hasFocus(screen.getByRole("button", { name: 'Accept "Weekly notes"' }))).toBe(true);

        // The next attempt clears the alert.
        await user.click(screen.getByRole("button", { name: 'Accept "Weekly notes"' }));
        await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    });
});
