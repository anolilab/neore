// @vitest-environment jsdom

/**
 * The menu row and its dialog, with the real dialog: the plan is read once and copied into state, it leaves the query cache and is cleared,
 * Move is one call however fast it is pressed and is never queued, and the session says how the move stands (copying, waiting for the agent,
 * done, failed): not the marker going away.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "f".repeat(64);

const harness = vi.hoisted(() => {
    return {
        applyHold: undefined as Promise<void> | undefined,
        applyOptions: undefined as unknown,
        applyResult: { started: true } as Record<string, unknown>,
        calls: [] as [string, unknown][],
        client: undefined as unknown as {
            getQueryCache: () => { getAll: () => { queryKey: ReadonlyArray<unknown> }[] };
            invalidateQueries: () => Promise<void>;
        },
        finalFocus: undefined as unknown,
        liveSession: undefined as Record<string, unknown> | undefined,
        option: { canMove: true, remoteAllowEnds: false } as unknown,
        optionError: false,
        optionOptions: [] as unknown[],
        optionReads: 0,
        plan: undefined as unknown,
        planHold: undefined as Promise<void> | undefined,
        planStart: undefined as Record<string, unknown> | undefined,
        session: {} as Record<string, unknown>,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values), message: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});
vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: ({ error }: { error: Error }) => error.message };
});
vi.mock("@neore/ui/components/responsive-dialog", async (importOriginal) => {
    const real = await importOriginal<typeof import("@neore/ui/components/responsive-dialog")>();

    return {
        ...real,
        DialogContent: (props: ComponentProps<typeof real.DialogContent>) => {
            const { finalFocus } = props;

            harness.finalFocus = finalFocus;

            return <real.DialogContent {...props} />;
        },
    };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => true };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const mutation = (name: string, run: (args: Record<string, unknown>) => unknown, onOptions?: (options: unknown) => void) => {
        return {
            mutationOptions: (_arguments?: unknown, options?: unknown) => {
                onOptions?.(options);

                return {
                    mutationFn: async (args: Record<string, unknown>) => {
                        harness.calls.push([name, args]);

                        return run(args);
                    },
                };
            },
        };
    };
    const crpc = {
        acp: {
            functions: {
                getHostSession: {
                    // The live read answers from the socket's last push (`liveSession`, which can be stale); a one-shot read asks the backend.
                    queryOptions: (args: unknown, options?: { live?: boolean }) => {
                        return {
                            queryFn: async () => (options?.live === false ? harness.session : (harness.liveSession ?? harness.session)),
                            queryKey: ["getHostSession", args],
                        };
                    },
                },
            },
            move: {
                acknowledgeMovePlan: mutation("acknowledge", () => null),
                applyHostMove: mutation(
                    "apply",
                    async () => {
                        await harness.applyHold;

                        return harness.applyResult;
                    },
                    (options) => {
                        harness.applyOptions = options;
                    },
                ),
                getMoveOption: {
                    queryOptions: (args: unknown, options?: unknown) => {
                        if (args === skipToken) {
                            return { queryFn: skipToken, queryKey: ["getMoveOption", "skip"] };
                        }

                        harness.optionOptions.push(options);

                        return {
                            queryFn: async () => {
                                harness.optionReads += 1;

                                if (harness.optionError) {
                                    throw new Error("no answer");
                                }

                                return harness.option;
                            },
                            queryKey: ["getMoveOption", args],
                        };
                    },
                },
                getMovePlan: {
                    queryKey: (args: unknown) => ["getMovePlan", args],
                    queryOptions: (args: unknown) => {
                        if (args === skipToken) {
                            return { queryFn: skipToken, queryKey: ["getMovePlan", "skip"] };
                        }

                        return {
                            queryFn: async () => {
                                await harness.planHold;

                                return harness.plan;
                            },
                            queryKey: ["getMovePlan", args],
                        };
                    },
                },
                planHostMove: mutation("plan", () => harness.planStart ?? { callId: `call-${harness.calls.length}` }),
            },
        },
    };

    return { useCRPC: () => crpc };
});

const { default: MobileHeaderActions } = await import("@/features/layout/components/mobile-header-actions");
const { default: MoveAction } = await import("./move-action");

// The dialog is a lazy chunk of the action: load it here, so the first test that opens it does not spend its second on the first transform of the module.
await import("./move-dialog");

const counts = (fields: Record<string, number> = {}) => {
    return { changed: 0, deleted: 0, new: 0, ...fields };
};

const READY_PLAN = {
    plan: {
        hooks: true,
        more: true,
        rows: [
            { change: "changed", fate: "copied", path: "src/orders/totals.ts" },
            { change: "new", fate: "copied", path: "notes/scratch.md" },
            { change: "deleted", fate: "copied", path: "src/old.ts" },
            { change: "new", fate: "stays", path: ".env", why: "secret" },
            { change: "new", fate: "stays", path: "dist", why: "ignored" },
        ],
        terminals: 2,
        token: TOKEN,
        totals: { copied: counts({ changed: 1, deleted: 1, new: 3 }), stays: counts({ new: 3 }) },
        unnamed: 1,
    },
    state: "ready",
};

const manyChanges = () => {
    return {
        plan: {
            ...READY_PLAN.plan,
            rows: Array.from({ length: 12 }, (_, index) => {
                return { change: "changed", fate: "copied", path: `src/file-${String(index)}.ts` };
            }),
            totals: { copied: counts({ changed: 12 }), stays: counts() },
            unnamed: 0,
        },
        state: "ready",
    };
};

const mount = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    harness.client = client;
    render(
        <QueryClientProvider client={client}>
            <MoveAction threadId="th1" />
        </QueryClientProvider>,
    );

    return userEvent.setup();
};

const REASON_PATTERN = /The agent is working on a message/u;
const MERGE_PATTERN = /merge, rebase/u;
const COPYING_PATTERN = /Copying 5 changes to the new worktree/u;
const EARLIER_PATTERN = /earlier list of this chat/u;
const ALLOWED_ON_COMPUTER_PATTERN = /can be allowed only on your computer/u;
const KEEPS_COPY_PATTERN = /keeps its copy/u;
const ALREADY_PATTERN = /already works in its own worktree/u;

const calls = (name: string) => harness.calls.filter(([called]) => called === name);

/** The session as the live read answers next: the open dialog reads it again. */
const sessionNow = async (session: Record<string, unknown>) => {
    harness.session = session;
    harness.liveSession = undefined;
    await act(async () => {
        await harness.client.invalidateQueries();
    });
};

const openAndMove = async () => {
    const user = mount();

    await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
    await user.click(await screen.findByRole("button", { name: "Move" }));

    return user;
};

beforeEach(() => {
    harness.applyHold = undefined;
    harness.finalFocus = undefined;
    harness.liveSession = undefined;
    harness.optionReads = 0;
    harness.applyOptions = undefined;
    harness.applyResult = { started: true };
    harness.calls = [];
    harness.option = { canMove: true, remoteAllowEnds: false };
    harness.optionError = false;
    harness.optionOptions = [];
    harness.plan = READY_PLAN;
    harness.planHold = undefined;
    harness.planStart = undefined;
    harness.session = { status: "idle" };
    vi.stubGlobal("matchMedia", (query: string) => {
        return { addEventListener: vi.fn(), addListener: vi.fn(), matches: false, media: query, removeEventListener: vi.fn(), removeListener: vi.fn() };
    });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

afterEach(() => {
    vi.useRealTimers();
});

describe("the move action", () => {
    it("is not shown when the option answers null", async () => {
        harness.option = null;
        mount();
        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });

        expect(screen.queryByRole("button", { name: "Move to its own worktree…" })).toBeNull();
    });

    it("is not shown when the read of the option fails", async () => {
        harness.optionError = true;
        mount();
        await new Promise((resolve) => {
            setTimeout(resolve, 20);
        });

        expect(screen.queryByRole("button", { name: "Move to its own worktree…" })).toBeNull();
    });

    it("reads the option once, not live", async () => {
        mount();
        await screen.findByRole("button", { name: "Move to its own worktree…" });

        expect(harness.optionOptions.length).toBeGreaterThan(0);
        expect(harness.optionOptions.every((options) => (options as { live?: boolean }).live === false)).toBe(true);
    });

    it("is shown disabled with its reason in words, reachable by keyboard, and does not open", async () => {
        harness.option = { canMove: "turn_running", remoteAllowEnds: false };

        const user = mount();
        const row = await screen.findByRole("button", { name: "Move to its own worktree…" });

        await user.tab();
        // eslint-disable-next-line testing-library/no-node-access -- the focused element is the thing under test
        expect(globalThis.document.activeElement).toBe(row);
        expect(row.getAttribute("aria-disabled")).toBe("true");
        expect(row.className).toContain("aria-disabled:opacity-60");
        expect(row.getAttribute("aria-describedby")).toBeTruthy();
        expect(screen.getByText(REASON_PATTERN).id).toBe(row.getAttribute("aria-describedby"));

        await user.keyboard("{Enter}");
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(calls("plan")).toHaveLength(0);
    });

    it("says in its own words that a Windows computer cannot move a chat yet", async () => {
        harness.option = { canMove: "unsupported_platform", remoteAllowEnds: false };
        mount();

        expect(await screen.findByText("Moving a chat to a worktree is not available on Windows yet.")).toBeTruthy();
    });
});

describe("the list", () => {
    it("asks for the plan once the session is read, drops the list from the cache and the backend", async () => {
        // The plan answers when the test lets it: "Reading…" is on the screen only until the list comes, which is too short to look for.
        let answerPlan: () => void = () => {};

        harness.planHold = new Promise<void>((resolve) => {
            answerPlan = resolve;
        });

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        expect(await screen.findByText("Reading the folder on your computer…")).toBeTruthy();

        answerPlan();

        expect(await screen.findByRole("list", { name: "Changes carried over to the worktree" })).toBeTruthy();
        expect(screen.getByText("Changed")).toBeTruthy();
        expect(screen.getByText("Deleted")).toBeTruthy();
        expect(screen.getByText("and 2 more")).toBeTruthy();

        await waitFor(() => expect(calls("acknowledge")).toHaveLength(1));
        await waitFor(() =>
            expect(
                harness.client
                    .getQueryCache()
                    .getAll()
                    .filter((query) => query.queryKey[0] === "getMovePlan" && typeof query.queryKey[1] === "object"),
            ).toHaveLength(0),
        );
    });

    it("puts what happens first, then what stays and matters, then the changes, then the ignored items closed", async () => {
        harness.option = { canMove: true, remoteAllowEnds: true };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const consequences = await screen.findByRole("list", { name: "What happens when this chat moves" });
        const matters = screen.getByRole("list", { name: "Items that stay in the project folder" });
        const changes = screen.getByRole("list", { name: "Changes carried over to the worktree" });
        const ignored = screen.getByRole("button", { name: "1 ignored item stays in the project folder" });
        // The document order is the reading order: each of these follows the one before it.
        const order = [consequences, matters, changes, ignored];
        const following = (first: Node, second: Node) => first.compareDocumentPosition(second) === Node.DOCUMENT_POSITION_FOLLOWING;

        expect(order.slice(1).every((element, index) => following(order[index] as Node, element))).toBe(true);
        expect(within(consequences).getByText("The agent starts a new session with a summary of this chat.")).toBeTruthy();
        expect(within(consequences).getByText(ALLOWED_ON_COMPUTER_PATTERN)).toBeTruthy();
        expect(within(consequences).getByText("2 running commands will stop.")).toBeTruthy();
        expect(screen.getByText("2 items stay in the project folder")).toBeTruthy();
        expect(screen.getByText("5 changes are carried over to the worktree")).toBeTruthy();
        expect(screen.getByText("Your project folder stays as it is.")).toBeTruthy();
        expect(screen.queryByText(KEEPS_COPY_PATTERN)).toBeNull();
        expect(screen.queryByText("dist")).toBeNull();
        expect(ignored.getAttribute("aria-expanded")).toBe("false");
    });

    it("leaves out the sentence about allowing on the computer when the move does not cause it", async () => {
        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
        await screen.findByRole("list", { name: "What happens when this chat moves" });

        expect(screen.queryByText(ALLOWED_ON_COMPUTER_PATTERN)).toBeNull();
    });

    it("names the first 8 changes and shows all of them on request, as many as the heading says", async () => {
        harness.plan = manyChanges();

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const list = await screen.findByRole("list", { name: "Changes carried over to the worktree" });

        expect(within(list).getAllByRole("listitem")).toHaveLength(8);
        await user.click(screen.getByRole("button", { name: "Show all 12" }));
        expect(within(screen.getByRole("list", { name: "Changes carried over to the worktree" })).getAllByRole("listitem")).toHaveLength(12);
        expect(screen.queryByRole("button", { name: "Show all 12" })).toBeNull();
    });

    it("keeps the paths out of analytics capture", async () => {
        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const list = await screen.findByRole("list", { name: "Changes carried over to the worktree" });

        // eslint-disable-next-line testing-library/no-node-access -- the capture class sits on an ancestor of the lists: that is what is under test
        expect(list.closest(".ph-no-capture")).not.toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- the same class covers what stays
        expect(screen.getByRole("list", { name: "Items that stay in the project folder" }).closest(".ph-no-capture")).not.toBeNull();
    });

    it("says the worktree starts from the last commit when nothing changed", async () => {
        harness.plan = {
            plan: { ...READY_PLAN.plan, hooks: false, rows: [], terminals: 0, totals: { copied: counts(), stays: counts() }, unnamed: 0 },
            state: "ready",
        };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
        expect(await screen.findByText("The worktree starts from your last commit.")).toBeTruthy();
    });
});

describe("refusals of the plan", () => {
    it("words a refusal and offers no retry for a final one", async () => {
        harness.plan = { reason: "already_in_worktree", state: "failed" };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toMatch(ALREADY_PATTERN);
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Read the list again" })).toBeNull();
    });

    it("offers a retry for a refusal that can pass", async () => {
        harness.plan = { reason: "unsafe_state", state: "failed" };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toMatch(MERGE_PATTERN);
        expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });

    it("says an earlier list is still being read when the plan is refused as moving and no move runs", async () => {
        harness.planStart = { reason: "moving" };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toMatch(EARLIER_PATTERN);
        expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    });
});

describe("Move", () => {
    it("sends one move for two quick clicks, never queued for a reconnect, and shows copying while it is pending", async () => {
        let release: () => void = () => undefined;

        harness.applyHold = new Promise<void>((resolve) => {
            release = resolve;
        });

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
        await user.dblClick(await screen.findByRole("button", { name: "Move" }));

        await waitFor(() => expect(calls("apply")).toHaveLength(1));
        expect(calls("apply")[0]?.[1]).toMatchObject({ threadId: "th1", token: TOKEN });
        expect(harness.applyOptions).toEqual({ onlineOnly: true });
        // The request is pending: the copying state, not "Reading…", and no Cancel that would cancel nothing.
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();
        expect(screen.queryByText("Reading the folder on your computer…")).toBeNull();
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
        expect(screen.getByText("You can close this. Closing it does not stop the move.")).toBeTruthy();
        // The paths are gone from the screen once Move is pressed.
        expect(screen.queryByText("totals.ts")).toBeNull();

        release();
        await waitFor(() => expect(calls("apply")).toHaveLength(1));
    });

    it("offers one button to read the list again when the folder changed", async () => {
        harness.applyResult = { reason: "changed_since" };

        const user = await openAndMove();

        await user.click(await screen.findByRole("button", { name: "Read the list again" }));

        await waitFor(() => expect(calls("plan")).toHaveLength(2));
    });

    it("follows the marker: copying, then waiting for the agent, then done once the session in the worktree is past starting", async () => {
        await openAndMove();
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();

        await sessionNow({ move: { state: "copying" }, status: "idle" });
        expect(screen.getByText(COPYING_PATTERN)).toBeTruthy();

        await sessionNow({ move: { state: "switching" }, status: "idle" });
        expect(await screen.findByText("The worktree is ready. Waiting for the agent to start in the worktree…")).toBeTruthy();

        // The switch: the marker is gone, and the newest session is the one in the worktree, still starting. That is not done.
        await sessionNow({ status: "starting", worktree: { state: "ready" } });
        expect(screen.getByText("The worktree is ready. Waiting for the agent to start in the worktree…")).toBeTruthy();
        expect(screen.queryByText("This chat now works in its own worktree.")).toBeNull();

        await sessionNow({ status: "idle", worktree: { state: "ready" } });
        expect(await screen.findByText("This chat now works in its own worktree.")).toBeTruthy();
    });

    it("says done for a session in a worktree whose marker was never seen", async () => {
        await openAndMove();
        await sessionNow({ status: "idle", worktree: { state: "ready" } });

        expect(await screen.findByText("This chat now works in its own worktree.")).toBeTruthy();
    });

    it("says the move failed, with its reason and the branch it left, and keeps saying it once the marker is cleared elsewhere", async () => {
        await openAndMove();
        await sessionNow({ move: { state: "copying" }, status: "idle" });
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();
        await sessionNow({ move: { branch: "neore/ab12cd34", reason: "no_room", state: "failed" }, status: "idle" });

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("This chat could not move and stays in the project folder.");
        expect(alert.textContent).toContain("not enough free disk space");
        expect(alert.textContent).toContain("neore/ab12cd34");

        await sessionNow({ status: "idle" });
        expect(screen.getByRole("alert").textContent).toContain("could not move");
        expect(screen.queryByText("This chat now works in its own worktree.")).toBeNull();
    });

    it("says it failed when the agent never started in the worktree and the chat is back to reopen in its folder", async () => {
        await openAndMove();
        await sessionNow({ canReopen: true, status: "ended" });

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("could not move");
    });

    it("does not take a failure marker an earlier move left for this move's, but says nothing happened after a grace", async () => {
        harness.session = { move: { reason: "no_room", state: "failed" }, status: "idle" };
        vi.useFakeTimers({ shouldAdvanceTime: true });

        await openAndMove();
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(6500);
        });

        // Once the grace is over, the marker still there is this move's: its own reason is shown.
        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("could not move");
        expect(alert.textContent).toContain("not enough free disk space");
    });

    it("shows the progress of a move that was already under way, and asks for no list", async () => {
        harness.session = { move: { state: "switching" }, status: "idle" };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        expect(await screen.findByText("The worktree is ready. Waiting for the agent to start in the worktree…")).toBeTruthy();
        expect(calls("plan")).toHaveLength(0);
    });

    it("starts the grace again when the connection returns, with a fresh read", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await openAndMove();
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();

        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        await act(async () => {
            globalThis.dispatchEvent(new Event("online"));
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(4000);
        });

        // 7 s in all, past the first grace, but it began again at 3 s: nothing is said yet.
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText(COPYING_PATTERN)).toBeTruthy();
    });
});

describe("when the live read is behind", () => {
    it("judges the grace on a one-shot read, so a stale socket does not turn a move that happened into a failure", async () => {
        // The socket's last push is from before the move; the backend, asked once, already has the worktree.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await openAndMove();
        harness.liveSession = { status: "idle" };
        harness.session = { status: "idle", worktree: { state: "ready" } };

        await act(async () => {
            await vi.advanceTimersByTimeAsync(6500);
        });

        expect(await screen.findByText("This chat now works in its own worktree.")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("does not keep the grace's failure: a worktree that shows up afterwards is followed", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await openAndMove();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(6500);
        });
        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("could not move");

        await sessionNow({ status: "starting", worktree: { state: "ready" } });
        expect(await screen.findByText("The worktree is ready. Waiting for the agent to start in the worktree…")).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("gives a tab that slept a fresh grace instead of a verdict from its stale read", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        await openAndMove();
        expect(await screen.findByText(COPYING_PATTERN)).toBeTruthy();

        // The clock jumps a minute (the tab slept), then the timer that was due fires late.
        await act(async () => {
            vi.setSystemTime(Date.now() + 60_000);
            await vi.advanceTimersByTimeAsync(6500);
        });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText(COPYING_PATTERN)).toBeTruthy();
    });
});

describe("what is counted", () => {
    it("counts the changes it names, says the rest, and puts items it cannot tell apart on their own line", async () => {
        harness.plan = {
            plan: {
                ...READY_PLAN.plan,
                rows: [
                    ...Array.from({ length: 10 }, (_, index) => {
                        return { change: "changed", fate: "copied", path: `src/file-${String(index)}.ts` };
                    }),
                    { change: "new", fate: "stays", path: ".env", why: "secret" },
                    { change: "new", fate: "stays", path: "dist", why: "ignored" },
                ],
                totals: { copied: counts({ changed: 14 }), stays: counts({ new: 10 }) },
                unnamed: 2,
            },
            state: "ready",
        };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));

        expect(await screen.findByText("14 changes are carried over to the worktree")).toBeTruthy();
        // Named: 1 row and 2 names that cannot be shown; the ignored group holds only what is listed in it.
        expect(screen.getByText("3 items stay in the project folder")).toBeTruthy();
        expect(screen.getByRole("button", { name: "1 ignored item stays in the project folder" })).toBeTruthy();
        expect(screen.getByText("6 more items stay in the project folder, but are not listed here.")).toBeTruthy();

        // "Show all" is the number it shows, and the changes the computer did not name are said after them.
        await user.click(screen.getByRole("button", { name: "Show all 10" }));
        expect(within(screen.getByRole("list", { name: "Changes carried over to the worktree" })).getAllByRole("listitem")).toHaveLength(10);
        expect(screen.getByText("and 4 more")).toBeTruthy();
    });
});

describe("the menu and the dialog's way back", () => {
    const mountInMenu = () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        harness.client = client;
        render(
            <QueryClientProvider client={client}>
                <MobileHeaderActions overflow={<MoveAction threadId="th1" />} />
            </QueryClientProvider>,
        );

        return userEvent.setup();
    };

    it("reads the option when the menu opens, and again each time it opens, never before", async () => {
        const user = mountInMenu();

        await new Promise((resolve) => {
            setTimeout(resolve, 30);
        });
        expect(harness.optionReads).toBe(0);

        await user.click(screen.getByRole("button", { name: "More actions" }));
        await screen.findByRole("button", { name: "Move to its own worktree…" });

        const first = harness.optionReads;

        expect(first).toBeGreaterThan(0);

        await user.keyboard("{Escape}");
        await user.click(screen.getByRole("button", { name: "More actions" }));
        await waitFor(() => expect(harness.optionReads).toBeGreaterThan(first));
    });

    it("hands the dialog a ref object that points at the menu's button, never a function", async () => {
        const user = mountInMenu();
        // Taken before the dialog opens: the menu is hidden from the accessibility tree while it is open.
        const menuButton = screen.getByRole("button", { name: "More actions" });

        await user.click(menuButton);
        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
        await screen.findByRole("dialog");

        const target = harness.finalFocus as { current: HTMLElement | null };

        expect(typeof target).toBe("object");
        expect(target.current).toBe(menuButton);
    });

    it("asks for a fresh plan when the dialog is closed and opened again after a refusal", async () => {
        harness.planStart = { reason: "moving" };

        const user = mount();

        await user.click(await screen.findByRole("button", { name: "Move to its own worktree…" }));
        await screen.findByText(EARLIER_PATTERN);
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        harness.planStart = undefined;
        await user.click(screen.getByRole("button", { name: "Move to its own worktree…" }));

        expect(await screen.findByRole("list", { name: "Changes carried over to the worktree" })).toBeTruthy();
        expect(calls("plan")).toHaveLength(2);
    });
});
