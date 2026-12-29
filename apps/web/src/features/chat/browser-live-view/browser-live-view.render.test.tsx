import { api } from "@neore/backend/api";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import BrowserLiveView from "./browser-live-view";
import { requestBrowserControl } from "./control-request";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "https://backend.example.test" } };
});

const { backend } = vi.hoisted(() => {
    return {
        backend: {
            browser: null as {
                accessUntil?: number;
                browserId: string;
                canControl?: boolean;
                /** `claim`: the lease's claim, `claim-1` when left out; a read that names a claim is told whether it matches. */
                control?: { byYou: boolean; claim?: string; claimIds?: string[]; until: number };
                currentUrl?: string;
                idleUntil: number;
                /** The server's clock at the answer; this device's when left out. */
                now?: number;
                /** The caller's grant revision the read saw (a grantee's answers carry it). */
                revision?: number;
            } | null,
            /** While set, the live query answers this (a push), whatever `browser` says. */
            liveAnswer: undefined as unknown,
            /** While set, a read past the subscription answers this (a replica's copy), whatever `browser` says. */
            oneShotAnswer: undefined as unknown,
            /** While set, a read past the subscription fails with it; the subscription still answers. */
            oneShotError: undefined as Error | undefined,
            handBack: vi.fn(),
            /** Per hand back reason, whether it was sent `onlineOnly` (refused offline instead of queued). */
            onlineOnly: {} as Record<string, boolean | undefined>,
            /** Whether an admin acts as this account. */
            impersonating: false,
            keep: vi.fn(),
            navigate: vi.fn(),
            /** When set, the status read fails with it. */
            statusError: undefined as Error | undefined,
            /** When set, only this thread's status read fails (with a network error). */
            failingThread: undefined as string | undefined,
            /** When set, this thread's status reads never answer. */
            pendingThread: undefined as string | undefined,
            /** When set, a one-off status read waits: each pushes here how to fail it, and none answers otherwise. */
            heldReads: undefined as ((error: Error) => void)[] | undefined,
            open: vi.fn(),
            take: vi.fn(),
            /** How often the status was read; `oneOffReads`: of those, the reads that were not the live query's. */
            oneOffReads: 0,
            /** While set, the live query's refetch answers its last push again, as a subscription does with nothing new. */
            replayLive: false,
            lastLive: undefined as unknown,
            statusReads: 0,
        },
    };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => backend.impersonating };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: (reference: unknown) => {
            if (reference === api.browser.live_view.takeControl) {
                return backend.take;
            }

            return reference === api.browser.live_view.navigateInControl ? backend.navigate : backend.open;
        },
        useCRPC: () => {
            return {
                browser: {
                    live_view: {
                        handBack: {
                            mutationOptions: (_overrides: unknown, call?: { onlineOnly?: boolean }) => {
                                return {
                                    mutationFn: async (args: { reason: string }) => {
                                        backend.onlineOnly[args.reason] = call?.onlineOnly;

                                        return await backend.handBack(args);
                                    },
                                };
                            },
                        },
                        keepControl: {
                            mutationOptions: () => {
                                return { mutationFn: backend.keep };
                            },
                        },
                        getThreadBrowser: {
                            queryOptions: (args: { claim?: string; threadId?: string }, options?: { live?: boolean }) => {
                                return {
                                    queryFn: async () => {
                                        backend.statusReads += 1;

                                        if (args.threadId !== undefined && args.threadId === backend.pendingThread) {
                                            return await new Promise(() => {
                                                // Never answers.
                                            });
                                        }

                                        if (args.threadId !== undefined && args.threadId === backend.failingThread) {
                                            throw new Error("network");
                                        }

                                        if (options?.live === false && backend.oneShotError !== undefined) {
                                            backend.oneOffReads += 1;

                                            throw backend.oneShotError;
                                        }

                                        if (options?.live === false && backend.oneShotAnswer !== undefined) {
                                            backend.oneOffReads += 1;

                                            return backend.oneShotAnswer;
                                        }

                                        if (options?.live !== false && backend.liveAnswer !== undefined) {
                                            return backend.liveAnswer;
                                        }

                                        if (options?.live === false) {
                                            backend.oneOffReads += 1;
                                        } else if (backend.replayLive && backend.lastLive !== undefined) {
                                            return backend.lastLive;
                                        }

                                        const held = backend.heldReads;

                                        if (options?.live === false && held !== undefined) {
                                            return await new Promise((_resolve, reject) => {
                                                held.push(reject);
                                            });
                                        }

                                        if (backend.statusError !== undefined) {
                                            throw backend.statusError;
                                        }

                                        if (backend.browser === null) {
                                            return { kind: "none", now: Date.now() };
                                        }

                                        const { control, ...browser } = backend.browser;
                                        const { claim = "claim-1", ...named } = control ?? { byYou: false, until: 0 };
                                        const answer = {
                                            kind: "running",
                                            now: Date.now(),
                                            ...browser,
                                            ...(control !== undefined && {
                                                control: { ...named, ...(args.claim !== undefined && { byClaim: named.byYou && claim === args.claim }) },
                                            }),
                                        };

                                        if (options?.live !== false) {
                                            backend.lastLive = answer;
                                        }

                                        return answer;
                                    },
                                    queryKey: ["browser", args],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const THREAD = "thread-1" as never;
const URL = "https://live.browser.run/ui/view?mode=tab";
const LIVE_VIEW = /Live view/u;

/** Unmounts the card the test rendered. */
const rendered: { unmount?: () => void } = {};

/** Renders the card; the query client is returned so a test can make the status read run again. */
const mountCard = (): QueryClient => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { unmount } = render(<BrowserLiveView threadId={THREAD} />, {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
    });

    rendered.unmount = unmount;

    return queryClient;
};

const OTHER_URL = "https://live.browser.run/ui/view?mode=tab&second";
const frameSource = (): string | null => screen.queryByTitle(LIVE_VIEW)?.getAttribute("src") ?? null;

/** Whether the page is shown; jsdom's `document.visibilityState` is read-only, so the test sets it. */
const setVisibility = (state: DocumentVisibilityState): void => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    document.dispatchEvent(new Event("visibilitychange"));
};

afterEach(async () => {
    // The card unmounts under fake timers, and hands back a tick later: that call runs here, not in the next test.
    vi.useFakeTimers();
    rendered.unmount?.();
    rendered.unmount = undefined;
    await vi.runAllTimersAsync();
    // Spies on the clock first (a test's `setTimeout` wraps the fake one), then the real clock back.
    vi.restoreAllMocks();
    vi.useRealTimers();
    setVisibility("visible");
    backend.browser = null;
    backend.statusError = undefined;
    backend.failingThread = undefined;
    backend.pendingThread = undefined;
    backend.heldReads = undefined;
    backend.statusReads = 0;
    backend.oneOffReads = 0;
    backend.replayLive = false;
    backend.lastLive = undefined;
    backend.liveAnswer = undefined;
    backend.oneShotAnswer = undefined;
    backend.oneShotError = undefined;
    backend.impersonating = false;
    Reflect.deleteProperty(navigator, "sendBeacon");
});

beforeEach(() => {
    for (const mock of [backend.open, backend.handBack, backend.keep, backend.navigate, backend.take]) {
        mock.mockReset();
    }

    backend.handBack.mockResolvedValue(true);
    backend.onlineOnly = {};
    // As the server answers: two more minutes from now.
    backend.keep.mockImplementation(async () => {
        return { until: Date.now() + 120_000 };
    });
});

describe("BrowserLiveView", () => {
    it("shows nothing while no browser runs for the thread", async () => {
        mountCard();

        await act(async () => {
            await Promise.resolve();
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
    });

    it("names the page, opens the read-only view on request and drops it on hide", async () => {
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 60_000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        mountCard();

        const region = await screen.findByRole("region", { name: "Browser" });

        expect(region.textContent).toContain("https://example.com/login");
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        // The URL is a credential: it is asked for only when the person opens the view.
        expect(backend.open).not.toHaveBeenCalled();

        const toggle = screen.getByRole("button", { name: "Watch live" });

        await userEvent.click(toggle);
        const frame = await screen.findByTitle("Live view of the agent's browser (read-only)");

        expect(frame.getAttribute("src")).toBe(URL);
        expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
        expect(screen.getByRole("button", { name: "Hide live view" }).getAttribute("aria-expanded")).toBe("true");

        await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
    });

    it.each(["unavailable", "ended"])("says the view is unavailable when the answer is %s", async (answer) => {
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 60_000 };
        backend.open.mockResolvedValue({ status: answer });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        const status = await screen.findByRole("status");

        expect(status.textContent).toBe("The live view is not available right now.");
    });

    it("leaves, taking the open view with it, once the browser sits idle past its reap", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 5000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(6000);
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
    });

    it("leaves with the open view once a reader's grant ends, and asks the status again", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { accessUntil: Date.now() + 5000, browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 60_000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);
        const liveReadsBefore = backend.statusReads - backend.oneOffReads;

        // Past the grant's end the server answers nothing.
        backend.browser = null;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(6000);
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        expect(screen.queryByText("https://example.com/login")).toBeNull();
        // The live query was asked again, not only the read past it.
        expect(backend.statusReads - backend.oneOffReads).toBeGreaterThan(liveReadsBefore);
    });

    it("stays gone once a reader's grant ends, though asking again answers the same last push", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const pushedAt = Date.now();

        // A live query's refetch answers the subscription's last push: the same answer, with the same server clock.
        backend.browser = { accessUntil: pushedAt + 10_000, browserId: "b-1", idleUntil: pushedAt + 600_000, now: pushedAt };
        mountCard();
        await screen.findByRole("region", { name: "Browser" });
        const liveReadsBefore = backend.statusReads - backend.oneOffReads;

        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_100);
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();

        // The card asked again: its later receipt time never moves the grant's end back into the future.
        for (const step of [1000, 5000, 30_000]) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(step);
            });
            expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        }

        expect(backend.statusReads - backend.oneOffReads).toBeGreaterThan(liveReadsBefore);
    });

    it("comes back when a read past the subscription sees the grant renewed, which pushes nothing", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.replayLive = true;
        backend.browser = { accessUntil: Date.now() + 10_000, browserId: "b-1", idleUntil: Date.now() + 600_000 };
        mountCard();
        await screen.findByRole("region", { name: "Browser" });

        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_100);
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();

        // Renewed for an hour: the subscription still answers its last push, so only the read past it on focus sees it.
        backend.browser = { accessUntil: Date.now() + 3_600_000, browserId: "b-1", idleUntil: Date.now() + 600_000 };
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });

        // Back with its control entry point, which the "Needs you" card offers on the same read.
        expect(await screen.findByRole("region", { name: "Browser" })).toBeTruthy();
    });

    it("stays gone after the grant's end though a read sampled before it arrives later, until one sampled after it", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const page = "https://example.com/login";
        const readAt = Date.now();
        const runningAt = (now: number, accessUntil: number) => {
            return { accessUntil, browserId: "b-1", canControl: true, currentUrl: page, idleUntil: now + 600_000, kind: "running", now, revision: 1 };
        };

        backend.browser = {
            accessUntil: readAt + 10_000,
            browserId: "b-1",
            canControl: true,
            currentUrl: page,
            idleUntil: readAt + 600_000,
            now: readAt,
            revision: 1,
        };
        mountCard();
        expect(await screen.findByText(page)).toBeTruthy();

        // The end passes; a read sent before it (same grant, a later server clock than the last push) arrives after it.
        backend.oneShotAnswer = runningAt(readAt + 5000, readAt + 10_000);
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_100);
        });
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
            await vi.advanceTimersByTimeAsync(100);
        });

        expect(backend.oneOffReads).toBeGreaterThan(0);
        expect(screen.queryByText(page)).toBeNull();
        expect(screen.queryByRole("button", { name: "Watch live" })).toBeNull();

        // A renewal, read after the end, shows it again.
        backend.oneShotAnswer = runningAt(readAt + 10_500, readAt + 3_600_000);
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });

        expect(await screen.findByText(page)).toBeTruthy();
    });

    it("keeps a grant's end from an answer of no browser: a running answer sampled before that end, arriving after it, shows nothing", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const page = "https://example.com/login";
        const readAt = Date.now();

        // No browser runs yet: the answers still name when the grant ends.
        backend.liveAnswer = { accessUntil: readAt + 10_000, kind: "none", now: readAt, revision: 1 };
        backend.oneShotAnswer = backend.liveAnswer;
        mountCard();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
        });
        expect(screen.queryByText(page)).toBeNull();

        // The end passes; a read sent before it (a browser had started, same grant) arrives after it.
        backend.oneShotAnswer = {
            accessUntil: readAt + 10_000,
            browserId: "b-1",
            canControl: true,
            currentUrl: page,
            idleUntil: readAt + 600_000,
            kind: "running",
            now: readAt + 5000,
            revision: 1,
        };
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10_100);
        });
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
            await vi.advanceTimersByTimeAsync(100);
        });

        expect(backend.oneOffReads).toBeGreaterThan(0);
        expect(screen.queryByText(page)).toBeNull();
        expect(screen.queryByRole("button", { name: "Watch live" })).toBeNull();
    });

    it("stays gone after a removal though a read past the subscription, from a copy of the grant that has not seen it, answers later", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const page = "https://example.com/login";
        const runningAt = (now: number, revision: number) => {
            return {
                accessUntil: now + 3_600_000,
                browserId: "b-1",
                canControl: true,
                currentUrl: page,
                idleUntil: now + 600_000,
                kind: "running",
                now,
                revision,
            };
        };

        backend.browser = {
            accessUntil: Date.now() + 3_600_000,
            browserId: "b-1",
            canControl: true,
            currentUrl: page,
            idleUntil: Date.now() + 600_000,
            revision: 1,
        };
        const queryClient = mountCard();

        expect(await screen.findByText(page)).toBeTruthy();

        // The removal pushes a denial with the removal's revision; a copy of the grant that lags still answers a read past
        // the subscription with the page, on a later server clock, but with the grant's older revision.
        backend.liveAnswer = { kind: "denied", now: Date.now(), revision: 2 };
        backend.oneShotAnswer = runningAt(Date.now() + 5000, 1);
        await act(async () => {
            await queryClient.refetchQueries({ exact: true, queryKey: ["browser", { threadId: THREAD }] });
        });
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
            await vi.advanceTimersByTimeAsync(100);
        });

        expect(backend.oneOffReads).toBeGreaterThan(0);
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        expect(screen.queryByText(page)).toBeNull();
        expect(screen.queryByRole("button", { name: "Watch live" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();

        // A renewal pushes nothing but advances the revision: the next read past the subscription shows the card again.
        backend.oneShotAnswer = runningAt(Date.now() + 6000, 3);
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });

        expect(await screen.findByText(page)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Watch live" })).toBeTruthy();
    });

    it("waits for a grant that ends weeks from now without waking up again and again, and leaves when it ends", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const DAY = 24 * 60 * 60 * 1000;

        const fakeSetTimeout = globalThis.setTimeout;
        // A browser fires a timer longer than 2^31 − 1 ms at once; the fake clock does not, so the test does what a browser does.
        const timers = vi
            .spyOn(globalThis, "setTimeout")
            .mockImplementation(((handler: () => void, delay?: number) =>
                fakeSetTimeout(handler, (delay ?? 0) > 2_147_483_647 ? 1 : delay)) as typeof setTimeout);

        backend.browser = { accessUntil: Date.now() + 30 * DAY, browserId: "b-1", idleUntil: Date.now() + 60 * DAY };
        mountCard();
        await screen.findByRole("region", { name: "Browser" });
        timers.mockClear();

        // A second in steps, each committed on its own (one `act` would batch the renders of a looping card into one).
        for (let step = 0; step < 20; step += 1) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(50);
            });
        }

        // A card that set a new timer on every render would have set one for each step.
        expect(timers.mock.calls.length).toBeLessThan(5);
        expect(screen.getByRole("region", { name: "Browser" })).toBeTruthy();

        backend.browser = null;
        await act(async () => {
            await vi.advanceTimersByTimeAsync(29 * DAY);
        });
        expect(screen.getByRole("region", { name: "Browser" })).toBeTruthy();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(DAY);
        });
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
    });

    it("drops a view that arrives after the person hid it again", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 60_000 };
        // The answer comes a second later, after the person hid the view again.
        backend.open.mockImplementation(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 1000);
            });

            return { connectBy: Date.now() + 60_000, status: "ok", url: URL };
        });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(2000);
        });

        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        expect(screen.getByRole("button", { name: "Watch live" }).getAttribute("aria-expanded")).toBe("false");
    });

    it("shows the newest attempt's answer when the person hid and reopened the view, whatever order the answers arrive in", async () => {
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 60_000 };
        const answers: ((value: unknown) => void)[] = [];

        backend.open.mockImplementation(
            async () =>
                await new Promise((resolve) => {
                    answers.push(resolve);
                }),
        );
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));
        await userEvent.click(screen.getByRole("button", { name: "Watch live" }));

        // The older attempt answers first, while the newer one is still opening: it must not fill the view.
        await act(async () => {
            answers[0]?.({ status: "unavailable" });
        });
        expect(screen.getByRole("status").textContent).toBe("Opening the live view…");

        await act(async () => {
            answers[1]?.({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        });

        expect(screen.getByTitle(LIVE_VIEW).getAttribute("src")).toBe(URL);
        expect(screen.queryByText("The live view is not available right now.")).toBeNull();
    });

    it.each([
        [{ code: "TOO_MANY_REQUESTS" }, "Too many live views were opened. Try again later."],
        [new Error("network"), "The live view could not be opened."],
    ])("shows a failed request as an error, not as an unavailable view (%o)", async (error, message) => {
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 60_000 };
        backend.open.mockRejectedValue(error);
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe(message);
    });

    it("asks for a fresh URL instead of framing one whose connect deadline passed while the tab slept", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        // The first answer arrives after the 60-second connect window (the tab was asleep); the second at once.
        backend.open
            .mockImplementationOnce(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 61_000);
                });

                return { connectBy: Date.now() - 1000, status: "ok", url: URL };
            })
            .mockResolvedValueOnce({ connectBy: Date.now() + 120_000, status: "ok", url: OTHER_URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(61_000);
        });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(100);
        });

        expect(backend.open).toHaveBeenCalledTimes(2);
        expect(frameSource()).toBe(OTHER_URL);
    });

    it("renews a view that did not connect in time once the hidden tab is shown, and leaves a connected one alone", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        backend.open
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: URL })
            .mockResolvedValueOnce({ connectBy: Date.now() + 120_000, status: "ok", url: OTHER_URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);
        // Backgrounded: the frame never loaded, and nothing is asked for while no one looks.
        setVisibility("hidden");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(61_000);
        });
        expect(backend.open).toHaveBeenCalledTimes(1);

        await act(async () => {
            setVisibility("visible");
        });
        expect(backend.open).toHaveBeenCalledTimes(2);
        expect(frameSource()).toBe(OTHER_URL);

        // This one connects: its deadline passing ends nothing.
        fireEvent.load(screen.getByTitle(LIVE_VIEW));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(61_000);
        });
        expect(backend.open).toHaveBeenCalledTimes(2);
        expect(frameSource()).toBe(OTHER_URL);
    });

    it("asks for a new URL when the agent's browser is replaced while the view is open", async () => {
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        backend.open
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: URL })
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: OTHER_URL });
        const queryClient = mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);
        expect(frameSource()).toBe(URL);

        backend.browser = { browserId: "b-2", idleUntil: Date.now() + 600_000 };
        await act(async () => {
            await queryClient.invalidateQueries();
        });

        await vi.waitFor(() => {
            expect(frameSource()).toBe(OTHER_URL);
        });
        expect(backend.open).toHaveBeenCalledTimes(2);
    });

    it("closes an open view while the server says someone else has control, and offers it again once it says it ended", async () => {
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        const queryClient = mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);

        // This device's clock runs ahead of the server's: the lease reads as passed here, but not on the server's clock,
        // and the view closes all the same.
        backend.browser = { browserId: "b-1", control: { byYou: false, until: Date.now() - 1000 }, idleUntil: Date.now() + 600_000, now: Date.now() - 5000 };
        await act(async () => {
            await queryClient.invalidateQueries();
        });

        await vi.waitFor(() => {
            expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        });
        expect(screen.getByRole("status").textContent).toBe("Someone else has control of this browser.");
        expect(screen.getByRole("button", { name: "Watch live" })).toHaveProperty("disabled", true);

        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        await act(async () => {
            await queryClient.invalidateQueries();
        });

        await vi.waitFor(() => {
            expect(screen.getByRole("button", { name: "Watch live" })).toHaveProperty("disabled", false);
        });
    });

    it("offers the view again once another person's lease ends on the server's clock, though no new answer comes", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        // The server's clock is 3 s behind this device's; the lease has 10 s left on it.
        const serverNow = Date.now() - 3000;

        backend.browser = { browserId: "b-1", control: { byYou: false, until: serverNow + 10_000 }, idleUntil: serverNow + 600_000, now: serverNow };
        mountCard();

        await screen.findByText("Someone else has control of this browser.");
        const reads = backend.statusReads;

        // 7.5 s on: `until` has passed on this device's clock, but the lease has 2.5 s left on the server's.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(7500);
        });
        expect(screen.getByRole("button", { name: "Watch live" })).toHaveProperty("disabled", true);

        // A lease that runs out writes nothing: the status stays the last answer, which still names it.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        expect(screen.getByRole("button", { name: "Watch live" })).toHaveProperty("disabled", false);
        expect(screen.queryByText("Someone else has control of this browser.")).toBeNull();
        expect(backend.statusReads).toBe(reads);
    });

    it("says the browser status could not be read, instead of hiding the card, and reads it again on request", async () => {
        backend.statusError = new Error("network");
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        mountCard();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");
        expect(screen.getByRole("region", { name: "Browser" })).toBeTruthy();

        backend.statusError = undefined;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("shows no error for a healthy chat it switches to from one whose status read failed", async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const other = "thread-2" as never;
        const idleUntil = Date.now() + 600_000;

        // The other chat's status was read before this chat's failed (an older answer), and its new read is still out.
        queryClient.setQueryData(
            ["browser", { threadId: other }],
            { browserId: "b-2", currentUrl: "https://example.com/other", idleUntil, kind: "running", now: Date.now() },
            {
                updatedAt: Date.now() - 60_000,
            },
        );
        backend.failingThread = THREAD;
        backend.pendingThread = other;

        const { rerender, unmount } = render(<BrowserLiveView threadId={THREAD} />, {
            wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
        });

        rendered.unmount = unmount;

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");

        rerender(<BrowserLiveView threadId={other} />);

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says the status could not be read when a refetch fails after an answer of no browser", async () => {
        const queryClient = mountCard();

        // The first answer (no browser) has arrived; a refetch while it runs would only join it.
        await vi.waitFor(() => {
            expect(queryClient.isFetching()).toBe(0);
        });
        expect(backend.statusReads).toBe(1);
        expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries();
        });

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");

        backend.statusError = undefined;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        await vi.waitFor(() => {
            expect(screen.queryByRole("region", { name: "Browser" })).toBeNull();
        });
    });

    it("closes an open view and offers a retry when a later status read fails", async () => {
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        const queryClient = mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries();
        });

        const alert = await screen.findByRole("alert");

        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        expect(screen.queryByText("https://example.com/login")).toBeNull();
        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");

        // The subscription comes back with only its last push, no answer newer than the failure: Try again reads past it.
        backend.statusError = undefined;
        backend.replayLive = true;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
    });

    it("closes the page when a status read fails within the millisecond the last answer came", async () => {
        const at = Date.now();

        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: at + 600_000 };
        // Every read, the answer and the failure after it, lands on one millisecond.
        vi.spyOn(Date, "now").mockReturnValue(at);
        const queryClient = mountCard();

        expect(await screen.findByText("https://example.com/login")).toBeTruthy();

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries();
        });

        const alert = await screen.findByRole("alert");

        expect(screen.queryByText("https://example.com/login")).toBeNull();
        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");
    });

    it("keeps an open view when only a read past the healthy subscription fails", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { accessUntil: Date.now() + 3_600_000, browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        await screen.findByTitle(LIVE_VIEW);

        // A grantee's status is read past the subscription on focus; that read fails, while the subscription, healthy,
        // answers its last push again.
        const readsBefore = backend.oneOffReads;

        backend.replayLive = true;
        backend.oneShotError = new Error("network");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(1000);
        });
        await act(async () => {
            focusManager.setFocused(false);
            focusManager.setFocused(true);
        });
        await vi.waitFor(() => {
            expect(backend.oneOffReads).toBeGreaterThan(readsBefore);
        });
        // The failure reaches the card on a later task: the fake clock runs it.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByTitle(LIVE_VIEW)).toBeTruthy();
    });

    it("reads the status once past its subscription when it recovers, and comes back on what that read says", async () => {
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        const queryClient = mountCard();
        const live = { exact: true, queryKey: ["browser", { threadId: THREAD }] };

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries(live);
        });
        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Whether the agent is using a browser could not be checked.");

        // The subscription comes back with only its last push: the card reads once past it, with no Try again.
        const readsBefore = backend.oneOffReads;

        backend.statusError = undefined;
        backend.replayLive = true;
        await act(async () => {
            await queryClient.refetchQueries(live);
        });

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(backend.oneOffReads).toBe(readsBefore + 1);
    });

    it("keeps the failure when the read past a recovered subscription fails too, and still reads again on Try again", async () => {
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        const queryClient = mountCard();
        const live = { exact: true, queryKey: ["browser", { threadId: THREAD }] };

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries(live);
        });
        await screen.findByRole("alert");

        // The subscription replays its last push, which answers; the one read past it still fails.
        const readsBefore = backend.oneOffReads;

        backend.replayLive = true;
        await act(async () => {
            await queryClient.refetchQueries(live);
        });
        await vi.waitFor(() => {
            expect(backend.oneOffReads).toBe(readsBefore + 1);
            expect(queryClient.isFetching()).toBe(0);
        });

        expect(screen.getByRole("alert").textContent).toBe("Whether the agent is using a browser could not be checked.");
        expect(screen.queryByRole("button", { name: "Watch live" })).toBeNull();

        backend.statusError = undefined;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
    });

    it("reads once more past a recovered subscription when the read it joined was sent before the recovery and fails", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", currentUrl: "https://example.com/login", idleUntil: Date.now() + 600_000 };
        const queryClient = mountCard();
        const live = { exact: true, queryKey: ["browser", { threadId: THREAD }] };

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();

        backend.statusError = new Error("network");
        await act(async () => {
            await queryClient.refetchQueries(live);
        });
        await screen.findByRole("alert");

        // Try again sends a read past the subscription, which is still out when the subscription comes back.
        const held: ((error: Error) => void)[] = [];
        const readsBefore = backend.oneOffReads;

        backend.heldReads = held;
        await userEvent.click(screen.getByRole("button", { name: "Try again" }));
        await vi.waitFor(() => {
            expect(held).toHaveLength(1);
        });

        backend.statusError = undefined;
        backend.replayLive = true;
        await act(async () => {
            await queryClient.refetchQueries(live);
        });
        // The query client hands the recovered answer to the card on a later task: the fake clock runs it.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });

        // The card's read past the recovered subscription joined the one still out.
        expect(backend.oneOffReads).toBe(readsBefore + 1);

        // The read sent before the recovery fails: the card reads once more, and comes back on that answer.
        backend.heldReads = undefined;
        await act(async () => {
            held[0]?.(new Error("network"));
        });

        expect(await screen.findByRole("button", { name: "Watch live" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(backend.oneOffReads).toBe(readsBefore + 2);
    });

    it("renews a frame that loaded only after its deadline, and offers a retry once the renewal does not connect either", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        backend.browser = { browserId: "b-1", idleUntil: Date.now() + 600_000 };
        backend.open
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: URL })
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: OTHER_URL })
            .mockResolvedValueOnce({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
        mountCard();

        await userEvent.click(await screen.findByRole("button", { name: "Watch live" }));
        const frame = await screen.findByTitle(LIVE_VIEW);

        // Backgrounded: the frame's load is held back past the deadline, so what loaded is the provider's refusal.
        setVisibility("hidden");
        await act(async () => {
            await vi.advanceTimersByTimeAsync(61_000);
        });
        fireEvent.load(frame);
        expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        expect(backend.open).toHaveBeenCalledTimes(1);

        await act(async () => {
            setVisibility("visible");
        });
        expect(backend.open).toHaveBeenCalledTimes(2);
        expect(frameSource()).toBe(OTHER_URL);

        // The renewal does not connect either: no third request on its own, an error with a retry instead.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(61_000);
        });
        expect(backend.open).toHaveBeenCalledTimes(2);
        expect(screen.getByRole("alert").textContent).toBe("The live view could not be opened.");

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));
        await vi.waitFor(() => {
            expect(frameSource()).toBe(URL);
        });
        expect(backend.open).toHaveBeenCalledTimes(3);
    });

    describe("taking control", () => {
        const CONTROL_URL = "https://live.browser.run/ui/view?mode=tab&control";
        const CONTROL_VIEW = "Live view of the agent's browser (you have control)";
        const READ_ONLY_VIEW = "Live view of the agent's browser (read-only)";

        const controllable = (): void => {
            backend.browser = { browserId: "b-1", canControl: true, idleUntil: Date.now() + 600_000 };
            backend.open.mockResolvedValue({ connectBy: Date.now() + 600_000, status: "ok", url: URL });
        };

        /** Pushes a new status, as the live query would after a write. */
        const push = async (queryClient: QueryClient, next: NonNullable<typeof backend.browser>): Promise<void> => {
            backend.browser = next;
            await act(async () => {
                await queryClient.invalidateQueries();
            });
        };

        /**
         * The person takes control under `claim`; the status then says they hold the lease until `until`. The view
         * connects, unless `connect` is false (its URL is then renewed past the connect deadline).
         */
        const takeControl = async (queryClient: QueryClient, until = Date.now() + 120_000, connect = true): Promise<void> => {
            backend.take.mockResolvedValueOnce({ claim: "claim-1", connectBy: Date.now() + 60_000, status: "ok", until, url: CONTROL_URL });
            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await push(queryClient, { ...backend.browser!, control: { byYou: true, until } });

            const frame = await screen.findByTitle(CONTROL_VIEW);

            if (connect) {
                fireEvent.load(frame);
            }
        };

        const typeAddress = async (url = "https://example.com/next"): Promise<void> => {
            const address = screen.getByRole("textbox", { name: "Page address" });

            await userEvent.clear(address);
            await userEvent.type(address, url);
            await userEvent.click(screen.getByRole("button", { name: "Go" }));
        };

        it("takes control when the chat's Needs you card asks for this thread, and only for it", async () => {
            controllable();
            mountCard();
            await screen.findByRole("button", { name: "Take control" });
            backend.take.mockResolvedValueOnce({
                claim: "claim-1",
                connectBy: Date.now() + 60_000,
                status: "ok",
                until: Date.now() + 120_000,
                url: CONTROL_URL,
            });
            Element.prototype.scrollIntoView = vi.fn();

            expect(requestBrowserControl("thread-other")).toBe(false);
            expect(backend.take).not.toHaveBeenCalled();

            await act(async () => {
                expect(requestBrowserControl(THREAD)).toBe(true);
            });
            expect(backend.take).toHaveBeenCalledExactlyOnceWith({ threadId: THREAD });
            expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
        });

        it("opens the interactive view, and hands back under its claim to a read-only one", async () => {
            controllable();
            backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
            const queryClient = mountCard();

            await takeControl(queryClient);
            expect(frameSource()).toBe(CONTROL_URL);
            expect(backend.open).not.toHaveBeenCalled();

            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));

            expect(backend.handBack.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", reason: "handed_back", threadId: THREAD });
            expect(await screen.findByTitle(READ_ONLY_VIEW)).toBeTruthy();
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(await screen.findByText("You handed the browser back to the agent.")).toBeTruthy();
        });

        it("offers no control to a read-only viewer", async () => {
            backend.browser = { browserId: "b-1", canControl: false, idleUntil: Date.now() + 60_000 };
            mountCard();

            await screen.findByRole("button", { name: "Watch live" });
            expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
        });

        it.each([
            ["busy", "The agent is finishing a browser action, which can take over a minute. Try again shortly."],
            ["taken", "Someone else has control of this browser."],
            ["unavailable", "The live view is not available right now."],
        ])("says why control was not given when the answer is %s", async (answer, message) => {
            controllable();
            backend.take.mockResolvedValue({ status: answer });
            mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));

            expect(await screen.findByRole("status")).toHaveProperty("textContent", message);
        });

        it("keeps sending the old claim while a renewal is minted, and the new one once it answers ok", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const renewal: ((value: unknown) => void)[] = [];

            await takeControl(queryClient, Date.now() + 90_000, false);
            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        renewal.push(resolve);
                    }),
            );
            // The interactive URL never connected: its one renewal is asked for.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });
            expect(backend.take).toHaveBeenCalledTimes(2);

            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            expect(backend.keep.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", threadId: THREAD });
            // A hand back now would name the claim the renewal replaces: it waits for the renewal's answer.
            expect(screen.getByRole("button", { name: "Hand back" })).toHaveProperty("disabled", true);

            await act(async () => {
                renewal[0]?.({ claim: "claim-2", connectBy: Date.now() + 60_000, status: "ok", until: Date.now() + 120_000, url: OTHER_URL });
            });
            expect(frameSource()).toBe(OTHER_URL);

            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
            expect(backend.handBack.mock.calls[0]?.[0]).toEqual({ claim: "claim-2", reason: "handed_back", threadId: THREAD });
        });

        it("names the claim a renewal refreshes, and hands back both claims when the person hides the view while it is minted", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const renewal: ((value: unknown) => void)[] = [];

            await takeControl(queryClient, Date.now() + 90_000, false);
            expect(backend.take.mock.calls[0]?.[0]).toEqual({ threadId: THREAD });
            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        renewal.push(resolve);
                    }),
            );
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });
            // The server can tell this view's renewal from another tab taking over, and ends the lease if this view closes.
            expect(backend.take.mock.calls[1]?.[0]).toEqual({ renews: "claim-1", threadId: THREAD });

            await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);

            await act(async () => {
                renewal[0]?.({ claim: "claim-2", connectBy: Date.now() + 60_000, status: "ok", until: Date.now() + 120_000, url: OTHER_URL });
            });
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([
                { claim: "claim-1", reason: "left", threadId: THREAD },
                { claim: "claim-2", reason: "left", threadId: THREAD },
            ]);
            expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        });

        it("closes the interactive view and hands back when a renewal answers unavailable", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 600_000, false);
            backend.take.mockResolvedValueOnce({ status: "unavailable" });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });

            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("The live view is not available right now.")).toBeTruthy();
            expect(backend.handBack.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", reason: "left", threadId: THREAD });
            expect(screen.queryByRole("button", { name: "Hand back" })).toBeNull();
        });

        it("closes the interactive view once keepControl answers that this tab no longer holds control", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.keep.mockResolvedValue(null);
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));

            await vi.waitFor(() => {
                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            });
            expect(screen.getByText("You no longer have control of the browser.")).toBeTruthy();
            expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
        });

        it("closes the interactive view and hands back once the person may no longer write", async () => {
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient);
            await push(queryClient, { ...backend.browser!, canControl: false });

            await vi.waitFor(() => {
                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            });
            expect(backend.handBack.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", reason: "left", threadId: THREAD });
            expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
        });

        it("hands back under its claim when the card unmounts as the status answers no browser", async () => {
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient);
            backend.browser = null;
            await act(async () => {
                await queryClient.invalidateQueries();
            });

            // The card hands back a tick after it unmounts (a remount at once is not leaving).
            await vi.waitFor(() => {
                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
                expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
            });
        });

        it("hands back when the person hides the view", async () => {
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient);
            await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));

            // No one waits for this answer: offline it is queued for the reconnect.
            expect(backend.onlineOnly).toEqual({ left: undefined });
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
            expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        });

        it("hands back and closes the interactive view when the person leaves the page", async () => {
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient);
            await act(async () => {
                globalThis.dispatchEvent(new Event("pagehide"));
            });

            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.queryByText("Opening the live view…")).toBeNull();
        });

        it("sends the claim's release token as a beacon when the page closes, which outlives the page", async () => {
            controllable();
            const beacon = vi.fn((_url: string | globalThis.URL, _body?: BodyInit | null) => true);

            Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: beacon });
            const queryClient = mountCard();
            const until = Date.now() + 120_000;

            backend.take.mockResolvedValueOnce({
                claim: "claim-1",
                claimId: "id-1",
                connectBy: Date.now() + 60_000,
                release: "release-1",
                status: "ok",
                until,
                url: CONTROL_URL,
            });
            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await push(queryClient, { ...backend.browser!, control: { byYou: true, until } });
            fireEvent.load(await screen.findByTitle(CONTROL_VIEW));

            await act(async () => {
                globalThis.dispatchEvent(new Event("pagehide"));
            });

            expect(beacon).toHaveBeenCalledOnce();
            expect(String(beacon.mock.calls[0]?.[0])).toBe("https://backend.example.test/browser/release");
            expect(beacon.mock.calls[0]?.[1]).toBe("release-1");
            // The mutation still goes too: whichever lands first ends the lease, the other changes nothing.
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it("closes the interactive view as soon as the status names another tab's claim, without handing it back", async () => {
            controllable();
            const queryClient = mountCard();
            const until = Date.now() + 120_000;

            backend.take.mockResolvedValueOnce({ claim: "claim-1", claimId: "id-1", connectBy: Date.now() + 60_000, status: "ok", until, url: CONTROL_URL });
            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claimIds: ["id-1"], until } });
            fireEvent.load(await screen.findByTitle(CONTROL_VIEW));
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();

            // The person took control in another tab: the lease is theirs still, under that tab's claim.
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claimIds: ["id-2"], until } });

            expect(await screen.findByText("You no longer have control of the browser.")).toBeTruthy();
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(backend.keep).not.toHaveBeenCalled();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("keeps control when a status older than its claim names another, or its own renewal's claim is named first", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const until = Date.now() + 90_000;
            const renewal: ((value: unknown) => void)[] = [];

            backend.take.mockResolvedValueOnce({ claim: "claim-1", claimId: "id-1", connectBy: Date.now() + 60_000, status: "ok", until, url: CONTROL_URL });
            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claimIds: ["id-1"], until } });
            await screen.findByTitle(CONTROL_VIEW);
            // A status read before this tab's claim was written says nothing about it.
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claimIds: ["id-0"], until }, now: Date.now() - 10_000 });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();

            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        renewal.push(resolve);
                    }),
            );
            // The URL never connected: its renewal is minted, and the server names the new claim before it answers.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });
            expect(backend.take).toHaveBeenCalledTimes(2);
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claimIds: ["id-2"], until: Date.now() + 120_000 }, now: Date.now() });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(10);
            });
            // The renewal is still being minted: this tab's view stays, waiting for its answer.
            expect(screen.queryByText("You no longer have control of the browser.")).toBeNull();

            await act(async () => {
                renewal[0]?.({ claim: "claim-2", claimId: "id-2", connectBy: Date.now() + 60_000, status: "ok", until: Date.now() + 120_000, url: OTHER_URL });
            });
            expect(frameSource()).toBe(OTHER_URL);
            expect(screen.queryByText("You no longer have control of the browser.")).toBeNull();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("sends a hand back beacon when the page closes while the person's own hand back is out", async () => {
            controllable();
            const beacon = vi.fn((_url: string | globalThis.URL, _body?: BodyInit | null) => true);

            Object.defineProperty(navigator, "sendBeacon", { configurable: true, value: beacon });
            const handedBack: ((value: boolean) => void)[] = [];

            backend.handBack.mockImplementation(
                async () =>
                    await new Promise((resolve) => {
                        handedBack.push(resolve);
                    }),
            );
            const queryClient = mountCard();
            const until = Date.now() + 120_000;

            backend.take.mockResolvedValueOnce({
                claim: "claim-1",
                claimId: "id-1",
                connectBy: Date.now() + 60_000,
                release: "release-1",
                status: "ok",
                until,
                url: CONTROL_URL,
            });
            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await push(queryClient, { ...backend.browser!, control: { byYou: true, until } });
            fireEvent.load(await screen.findByTitle(CONTROL_VIEW));
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));

            await act(async () => {
                globalThis.dispatchEvent(new Event("pagehide"));
            });

            // The close may cut the hand back's mutation off: the beacon outlives the page, and says it was handed back.
            expect(beacon).toHaveBeenCalledOnce();
            expect(beacon.mock.calls[0]?.[1]).toBe("release-1\nhanded_back");
            // The page's own leave says so too, so neither request that lands first tells the agent the person left.
            expect(backend.handBack.mock.calls.map(([args]) => args.reason)).toEqual(["handed_back", "handed_back"]);

            await act(async () => {
                for (const resolve of handedBack) {
                    resolve(true);
                }
            });
        });

        it("ignores a page answer that comes back after control moved on to a new lease", async () => {
            controllable();
            const answers: ((value: unknown) => void)[] = [];

            backend.navigate.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        answers.push(resolve);
                    }),
            );
            const queryClient = mountCard();

            await takeControl(queryClient);
            await typeAddress();
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
            await push(queryClient, { ...backend.browser!, control: undefined });
            await takeControl(queryClient);

            await act(async () => {
                answers[0]?.({ error: "You do not have control of the browser.", status: "refused" });
            });

            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.getByRole("button", { name: "Go" })).toHaveProperty("disabled", false);
        });

        it("hands back a lease whose answer came after the person hid the view", async () => {
            controllable();
            const late: ((value: unknown) => void)[] = [];

            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        late.push(resolve);
                    }),
            );
            mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await userEvent.click(screen.getByRole("button", { name: "Hide live view" }));
            await act(async () => {
                late[0]?.({ claim: "claim-late", connectBy: Date.now() + 60_000, status: "ok", until: Date.now() + 120_000, url: CONTROL_URL });
            });

            expect(backend.handBack.mock.calls[0]?.[0]).toEqual({ claim: "claim-late", reason: "left", threadId: THREAD });
            expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
        });

        it("warns before an idle hand back, keeps control on request until the end it answers, and closes the view then", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.keep.mockResolvedValue({ until: Date.now() + 120_000 });
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            expect(screen.queryByRole("button", { name: "Keep control" })).toBeNull();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            expect(backend.keep.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", threadId: THREAD });

            // Past the status's end, and no push of the renewal came: the end Keep control answered counts.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Keep control" })).toBeNull();
            expect(backend.handBack).not.toHaveBeenCalled();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(80_000);
            });

            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("Control of the browser is back with the agent.")).toBeTruthy();
            expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
        });

        it("opens a typed page under the claim, and says why one was refused", async () => {
            controllable();
            backend.navigate.mockResolvedValue({ error: "URL is not allowed", status: "refused" });
            const queryClient = mountCard();

            await takeControl(queryClient);
            await typeAddress();

            expect(backend.navigate.mock.calls[0]?.[0]).toEqual({ claim: "claim-1", threadId: THREAD, url: "https://example.com/next" });
            const alert = await screen.findByRole("alert");

            expect(alert).toHaveProperty("textContent", "That page could not be opened: URL is not allowed");

            const address = screen.getByRole("textbox", { name: "Page address" });

            expect(address.getAttribute("aria-invalid")).toBe("true");
            expect(address.getAttribute("aria-describedby")).toBe(alert.id);
        });

        it("waits for a slow page without giving up, and keeps the view while it loads", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.navigate.mockImplementation(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 70_000);
                });

                return { status: "ok" };
            });
            const queryClient = mountCard();

            // A load grants the lease a fresh window: the status the page's load pushes moves `until`.
            await takeControl(queryClient, Date.now() + 600_000);
            await typeAddress();
            expect(screen.getByText("Opening the page. This can take up to a minute.")).toBeTruthy();
            expect(screen.getByRole("button", { name: "Go" })).toHaveProperty("disabled", true);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(70_100);
            });

            expect(screen.queryByText("Opening the page. This can take up to a minute.")).toBeNull();
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.queryByRole("alert")).toBeNull();
        });

        it("says a timed-out page is still loading for about 15 seconds", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.navigate.mockResolvedValue({ error: "The page you opened is still loading.", status: "refused" });
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 600_000);
            await typeAddress();

            expect(await screen.findByText("The page you opened is still loading.")).toBeTruthy();
            expect(screen.queryByRole("alert")).toBeNull();
            await act(async () => {
                await vi.advanceTimersByTimeAsync(15_100);
            });
            expect(screen.queryByText("The page you opened is still loading.")).toBeNull();
        });

        it.each([
            [{ status: "closed" }, "The agent's browser closed while the page loaded."],
            [{ error: "You do not have control of the browser.", status: "refused" }, "You no longer have control of the browser."],
        ])("closes the interactive view when navigating answers %o", async (answer, message) => {
            controllable();
            backend.navigate.mockResolvedValue(answer);
            const queryClient = mountCard();

            await takeControl(queryClient);
            await typeAddress();

            expect(await screen.findByText(message)).toBeTruthy();
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
        });

        it("closes the interactive view and offers control again when the renderer replaced the browser", async () => {
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient);
            await push(queryClient, { browserId: "b-2", canControl: true, idleUntil: Date.now() + 600_000 });

            expect(await screen.findByText("The agent's browser was replaced, and control went back to the agent. You can take control again.")).toBeTruthy();
            expect(screen.queryByTitle(LIVE_VIEW)).toBeNull();
            expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
            expect(backend.take).toHaveBeenCalledTimes(1);
        });

        it("says control is not available while impersonating, with no retry", async () => {
            controllable();
            backend.impersonating = true;
            backend.take.mockRejectedValue({ code: "FORBIDDEN" });
            mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));

            expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Taking control is not available while impersonating.");
            expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        });

        it("closes the interactive view and hands back when keeping control is refused while impersonating", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.impersonating = true;
            backend.keep.mockRejectedValue({ code: "FORBIDDEN" });
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));

            expect(await screen.findByText("Taking control is not available while impersonating.")).toBeTruthy();
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it("closes the interactive view and hands back when opening a page is refused while impersonating", async () => {
            controllable();
            backend.impersonating = true;
            backend.navigate.mockRejectedValue({ data: { code: "FORBIDDEN" } });
            const queryClient = mountCard();

            await takeControl(queryClient);
            await typeAddress();

            expect(await screen.findByText("Taking control is not available while impersonating.")).toBeTruthy();
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it("keeps a new lease while the status read still answers from before it was written", async () => {
            controllable();
            // `connectBy` names the server's clock when the lease was answered: a read before that has not seen it.
            backend.take.mockResolvedValueOnce({
                claim: "claim-1",
                connectBy: Date.now() + 61_000,
                status: "ok",
                until: Date.now() + 120_000,
                url: CONTROL_URL,
            });
            const queryClient = mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            expect(await screen.findByTitle(CONTROL_VIEW)).toBeTruthy();

            // A late read from before the lease (the person's earlier lease, handed back) changes nothing.
            await push(queryClient, { ...backend.browser!, control: undefined, now: Date.now() - 1000 });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();

            // A read after the lease was written that says it is gone ends it.
            await push(queryClient, { ...backend.browser!, control: undefined, now: Date.now() + 2000 });
            await vi.waitFor(() => {
                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            });
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it("closes a lease no status read ever confirmed at the end the server gave it, warning first, on the server's clock", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            // The server's clock is 5 s behind this device's.
            const serverNow = Date.now() - 5000;

            backend.browser = { ...backend.browser!, idleUntil: serverNow + 3_600_000, now: serverNow };
            // A slow mint: answered long after the lease was written, and after every status read the card gets, so none
            // of them has seen the lease (its push was lost). The lease still ends 120 s after it was written.
            backend.take.mockResolvedValueOnce({
                claim: "claim-1",
                connectBy: serverNow + 600_000,
                status: "ok",
                until: serverNow + 120_000,
                url: CONTROL_URL,
            });
            mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            fireEvent.load(await screen.findByTitle(CONTROL_VIEW));

            await act(async () => {
                await vi.advanceTimersByTimeAsync(91_000);
            });
            expect(screen.getByRole("button", { name: "Keep control" })).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it.each([
            [
                "the browser was replaced",
                async (queryClient: QueryClient): Promise<void> => {
                    await push(queryClient, { browserId: "b-2", canControl: true, idleUntil: Date.now() + 600_000 });
                    await screen.findByText("The agent's browser was replaced, and control went back to the agent. You can take control again.");
                },
            ],
            [
                "the person left the page",
                async (): Promise<void> => {
                    await act(async () => {
                        globalThis.dispatchEvent(new Event("pagehide"));
                    });
                },
            ],
        ])("hands back a lease whose answer came after %s, and frames nothing", async (_, stopWanting) => {
            controllable();
            const late: ((value: unknown) => void)[] = [];

            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        late.push(resolve);
                    }),
            );
            const queryClient = mountCard();

            await userEvent.click(await screen.findByRole("button", { name: "Take control" }));
            await stopWanting(queryClient);
            await act(async () => {
                late[0]?.({ claim: "claim-late", connectBy: Date.now() + 60_000, status: "ok", until: Date.now() + 120_000, url: CONTROL_URL });
            });

            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-late", reason: "left", threadId: THREAD }]);
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.queryByRole("button", { name: "Hand back" })).toBeNull();
        });

        it("hands back a lease whose renewed view does not connect either", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 600_000, false);
            backend.take.mockResolvedValueOnce({ claim: "claim-2", connectBy: Date.now() + 61_000, status: "ok", until: Date.now() + 600_000, url: OTHER_URL });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });
            expect(frameSource()).toBe(OTHER_URL);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });

            expect(screen.getByRole("alert").textContent).toBe("The live view could not be opened.");
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-2", reason: "left", threadId: THREAD }]);
            expect(screen.queryByRole("button", { name: "Hand back" })).toBeNull();
        });

        it("hands back a lease whose renewal failed", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 600_000, false);
            backend.take.mockRejectedValueOnce(new Error("network"));
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });

            expect(screen.getByRole("alert").textContent).toBe("The live view could not be opened.");
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
            expect(screen.queryByRole("button", { name: "Hand back" })).toBeNull();
        });

        it.each([
            ["a request that never got through", new Error("network")],
            ["an unreadable gateway answer", { code: "INTERNAL", status: 500 }],
            ["offline", { code: "OFFLINE_NOT_QUEUED", status: 503 }],
        ])("tries a hand back that failed on %s again, keeps control meanwhile, and says so once it keeps failing", async (_, error) => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.handBack.mockRejectedValue(error);
            const queryClient = mountCard();

            await takeControl(queryClient);
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
            // Refused offline, never queued for the reconnect.
            expect(backend.onlineOnly).toEqual({ handed_back: true });
            // Still the person's until it lands.
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.getByRole("button", { name: "Hand back" })).toHaveProperty("disabled", true);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(10_000);
            });

            expect(backend.handBack).toHaveBeenCalledTimes(4);
            expect(screen.getByText("The browser could not be handed back. The agent gets it back on its own after two minutes without input.")).toBeTruthy();
            expect(screen.queryByText("You handed the browser back to the agent.")).toBeNull();
            // The lease is still theirs: the view stays, and they can hand back again.
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.getByRole("button", { name: "Hand back" })).toHaveProperty("disabled", false);
        });

        it("sends a hand back the server refused only once", async () => {
            controllable();
            backend.handBack.mockRejectedValue({ code: "BAD_REQUEST", status: 400 });
            const queryClient = mountCard();

            await takeControl(queryClient);
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));

            expect(
                await screen.findByText("The browser could not be handed back. The agent gets it back on its own after two minutes without input."),
            ).toBeTruthy();
            expect(backend.handBack).toHaveBeenCalledTimes(1);
        });

        it("does not say it handed back a lease that another of the person's tabs had taken over", async () => {
            controllable();
            backend.handBack.mockResolvedValue(false);
            const queryClient = mountCard();

            await takeControl(queryClient);
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));

            expect(await screen.findByText("You no longer have control of the browser.")).toBeTruthy();
            expect(screen.queryByText("You handed the browser back to the agent.")).toBeNull();
            expect(await screen.findByTitle(READ_ONLY_VIEW)).toBeTruthy();
        });

        it("keeps a renewed lease that a status read from before its write names by the old lease's end", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const renewal: ((value: unknown) => void)[] = [];

            await takeControl(queryClient, Date.now() + 90_000, false);
            backend.take.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        renewal.push(resolve);
                    }),
            );
            // The interactive URL never connected: its one renewal is asked for.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(61_000);
            });
            // Answered 5 s after the renewal's lease was written, which runs 120 s from now.
            await act(async () => {
                renewal[0]?.({ claim: "claim-2", connectBy: Date.now() + 65_000, status: "ok", until: Date.now() + 120_000, url: OTHER_URL });
            });
            fireEvent.load(await screen.findByTitle(CONTROL_VIEW));

            // A read made before that write arrives late: the person's old lease is gone in it, which would end this one.
            await push(queryClient, { ...backend.browser!, control: undefined, now: Date.now() });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(15_000);
            });

            expect(frameSource()).toBe(OTHER_URL);
            expect(screen.getByRole("button", { name: "Hand back" })).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        /** A `keepControl` answer the test gives when it chooses. */
        const heldRenewal = (): ((value: unknown) => void)[] => {
            const answers: ((value: unknown) => void)[] = [];

            backend.keep.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        answers.push(resolve);
                    }),
            );

            return answers;
        };

        it("keeps control past the old end while a renewal is out, and takes the end it answers", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            // The browser's idle end is the lease's: the card stays past it while it decides.
            backend.browser = { ...backend.browser!, idleUntil: Date.now() + 40_000 };
            const queryClient = mountCard();

            await takeControl(queryClient, backend.browser.idleUntil);
            const answers = heldRenewal();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            // The old end passes with the renewal still out.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(35_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();

            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("ends control once a renewal still out past the old end gives no answer in time", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            const answers = heldRenewal();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            await act(async () => {
                await vi.advanceTimersByTimeAsync(45_000);
            });

            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);

            // Answered at last, for a claim the card no longer holds: nothing comes back.
            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
        });

        it("keeps control when a renewal answers past its grace, as the status read then says the server moved the lease on", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            const answers = heldRenewal();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            // The renewal reached the server; its answer is slow, and the push that says so was lost.
            backend.browser = { ...backend.browser!, control: { byYou: true, until: start + 131_000 } };
            await act(async () => {
                await vi.advanceTimersByTimeAsync(45_000);
            });

            expect(backend.oneOffReads).toBe(1);
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();

            await act(async () => {
                answers[0]?.({ until: start + 131_000 });
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("ends control, saying why, when neither a renewal past its grace nor the status read after it answers", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            const answers = heldRenewal();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            backend.heldReads = [];
            await act(async () => {
                await vi.advanceTimersByTimeAsync(50_000);
            });
            // The status read after the grace is out: control holds until it has had as long again.
            expect(backend.oneOffReads).toBe(1);
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(20_000);
            });
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("Control of the browser is back with the agent: the server did not confirm in time that you still have it.")).toBeTruthy();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);

            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
        });

        it("lets a renewal sent while the status read is out decide, though the read then fails", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            backend.heldReads = [];
            await act(async () => {
                await vi.advanceTimersByTimeAsync(45_000);
            });
            expect(backend.heldReads).toHaveLength(1);

            const answers = heldRenewal();

            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            await act(async () => {
                backend.heldReads?.[0]?.(new Error("offline"));
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();

            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it.each([
            ["runs out of time", undefined],
            ["fails", new Error("offline")],
        ])("lets a page load decide when a status read still out as it starts %s while it loads", async (_, failure) => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            // A renewal that moves nothing, so the one the address sends next is held back by the throttle.
            backend.keep.mockResolvedValueOnce({ until: start + 40_000 });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(25_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            backend.heldReads = [];
            await act(async () => {
                await vi.advanceTimersByTimeAsync(20_000);
            });
            expect(backend.heldReads).toHaveLength(1);

            const loads: ((value: unknown) => void)[] = [];

            backend.navigate.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        loads.push(resolve);
                    }),
            );
            await typeAddress();
            expect(backend.keep).toHaveBeenCalledTimes(1);
            // The read runs out of time (or fails) while the page loads; the load then answers.
            await act(async () => {
                if (failure !== undefined) {
                    backend.heldReads?.[0]?.(failure);
                }

                await vi.advanceTimersByTimeAsync(20_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            await act(async () => {
                loads[0]?.({ status: "ok" });
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1000);
            });

            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("ends control at its own end though another of the person's tabs holds the lease longer", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            // The person took control in another tab: the status names their lease, under that tab's claim.
            await push(queryClient, { ...backend.browser!, control: { byYou: true, claim: "claim-2", until: Date.now() + 100_000 } });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(45_000);
            });

            expect(backend.oneOffReads).toBe(1);
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("Control of the browser is back with the agent.")).toBeTruthy();
        });

        it("takes a renewal's end that answers while a hand back is out", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            const answers = heldRenewal();

            const handedBack: ((value: boolean) => void)[] = [];

            backend.handBack.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        handedBack.push(resolve);
                    }),
            );
            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
            // The old end passes with the hand back still out: the lease runs on, and so does the view.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(35_000);
            });

            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.queryByTitle(READ_ONLY_VIEW)).toBeNull();

            await act(async () => {
                handedBack[0]?.(true);
            });
        });

        it.each([
            ["fails", { code: "BAD_REQUEST", status: 400 }, "You handed the browser back to the agent."],
            ["lands", true, "You handed the browser back to the agent."],
            ["finds the lease another tab's", false, "You no longer have control of the browser."],
        ] as const)(
            "turns the view read-only when a renewal answers null while a hand back is out, and the hand back %s after",
            async (_landing, answer, said) => {
                vi.useFakeTimers({ shouldAdvanceTime: true });
                controllable();
                backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
                const queryClient = mountCard();

                await takeControl(queryClient, Date.now() + 40_000);
                const answers = heldRenewal();
                const handedBack: { reject: (error: unknown) => void; resolve: (value: boolean) => void }[] = [];

                backend.handBack.mockImplementationOnce(
                    async () =>
                        await new Promise((resolve, reject) => {
                            handedBack.push({ reject, resolve });
                        }),
                );
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(11_000);
                });
                await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
                await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
                await act(async () => {
                    answers[0]?.(null);
                });

                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
                expect(await screen.findByTitle(READ_ONLY_VIEW)).toBeTruthy();
                expect(screen.getByText("You handed the browser back to the agent.")).toBeTruthy();

                await act(async () => {
                    if (typeof answer === "boolean") {
                        handedBack[0]?.resolve(answer);
                    } else {
                        handedBack[0]?.reject(answer);
                    }
                });

                expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
                expect(screen.getByTitle(READ_ONLY_VIEW)).toBeTruthy();
                expect(screen.getByText(said)).toBeTruthy();
                expect(
                    screen.queryByText("The browser could not be handed back. The agent gets it back on its own after two minutes without input."),
                ).toBeNull();
                expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
                expect(backend.open).toHaveBeenCalledTimes(1);
                expect(backend.handBack).toHaveBeenCalledTimes(1);
            },
        );

        it("keeps the read-only view a hand back landed in when a renewal still out answers null after it", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.open.mockResolvedValue({ connectBy: Date.now() + 60_000, status: "ok", url: URL });
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            const answers = heldRenewal();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));

            expect(await screen.findByTitle(READ_ONLY_VIEW)).toBeTruthy();
            expect(await screen.findByText("You handed the browser back to the agent.")).toBeTruthy();

            await act(async () => {
                answers[0]?.(null);
            });

            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByTitle(READ_ONLY_VIEW)).toBeTruthy();
            expect(screen.getByText("You handed the browser back to the agent.")).toBeTruthy();
            expect(screen.queryByText("You no longer have control of the browser.")).toBeNull();
            expect(screen.getByRole("button", { name: "Take control" })).toBeTruthy();
            expect(backend.open).toHaveBeenCalledTimes(1);
        });

        it("takes the end an earlier renewal answered, though a later one failed first", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            const answers = heldRenewal();

            backend.keep.mockRejectedValueOnce(new Error("offline"));
            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            expect(backend.keep).toHaveBeenCalledTimes(2);

            await act(async () => {
                answers[0]?.({ until: Date.now() + 120_000 });
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000);
            });

            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Keep control" })).toBeNull();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("keeps the card while its renewed lease runs, though the status push that moves the browser's idle end never came", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            backend.browser = { ...backend.browser!, idleUntil: Date.now() + 50_000 };
            const queryClient = mountCard();

            await takeControl(queryClient, Date.now() + 40_000);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(11_000);
            });
            await userEvent.click(screen.getByRole("button", { name: "Keep control" }));
            // Past the status's `idleUntil`: the renewal answered an end 120 s on.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(50_000);
            });

            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("reads the status once at the end it heard, and keeps a lease the server still holds", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            // The server moved the lease on, and the push that says so was lost.
            backend.browser = { ...backend.browser!, control: { byYou: true, until: start + 100_000 } };
            const reads = backend.statusReads;

            await act(async () => {
                await vi.advanceTimersByTimeAsync(45_000);
            });
            // Not the live query's refetch, which answers from its last push.
            expect(backend.statusReads).toBe(reads + 1);
            expect(backend.oneOffReads).toBe(1);
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();

            // Its end passes too: read again, the server no longer holds it.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000);
            });
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("Control of the browser is back with the agent.")).toBeTruthy();
            expect(backend.handBack.mock.calls.map(([args]) => args)).toEqual([{ claim: "claim-1", reason: "left", threadId: THREAD }]);
        });

        it("keeps control while a page loads past the lease's end, and takes the end the renewal after it answers", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            // The renewal sent with the address moves nothing; the one after the load does, two seconds after it is sent.
            backend.keep.mockResolvedValueOnce({ until: start + 40_000 });
            backend.keep.mockImplementationOnce(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 2000);
                });

                return { until: Date.now() + 120_000 };
            });
            backend.navigate.mockImplementation(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 70_000);
                });

                return { status: "ok" };
            });
            await typeAddress();
            const reads = backend.statusReads;

            await act(async () => {
                await vi.advanceTimersByTimeAsync(65_000);
            });
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.getByText("Opening the page. This can take up to a minute.")).toBeTruthy();

            await act(async () => {
                await vi.advanceTimersByTimeAsync(6000);
            });
            expect(backend.keep).toHaveBeenCalledTimes(2);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(30_000);
            });

            // The new end came from the renewal's answer, with no status read.
            expect(backend.statusReads).toBe(reads);
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.handBack).not.toHaveBeenCalled();
        });

        it("stops waiting for a page load that never answers once the server's hold and its grace are past, and ends a lease the status read does not confirm", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            // The renewal sent with the address moves nothing, and the load never answers.
            backend.keep.mockResolvedValueOnce({ until: start + 40_000 });
            const loads: ((value: unknown) => void)[] = [];

            backend.navigate.mockImplementation(
                async () =>
                    await new Promise((resolve) => {
                        loads.push(resolve);
                    }),
            );
            await typeAddress();
            const reads = backend.oneOffReads;

            await act(async () => {
                await vi.advanceTimersByTimeAsync(85_000);
            });
            // Past the lease's end, but within the load's hold: the load decides.
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(backend.oneOffReads).toBe(reads);

            await act(async () => {
                await vi.advanceTimersByTimeAsync(8000);
            });

            expect(backend.oneOffReads).toBe(reads + 1);
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.getByText("Control of the browser is back with the agent.")).toBeTruthy();
            expect(backend.handBack).toHaveBeenCalledWith(expect.objectContaining({ claim: "claim-1", reason: "left" }));

            // The dropped load answers after all: it changes nothing.
            await act(async () => {
                loads[0]?.({ status: "ok", url: "https://example.com/next" });
            });
            expect(screen.queryByTitle(CONTROL_VIEW)).toBeNull();
            expect(screen.queryByText("https://example.com/next")).toBeNull();
        });

        it("keeps control after dropping a page load that never answers, while the status read confirms the lease, and lets the person try again", async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            controllable();
            const queryClient = mountCard();
            const start = Date.now();

            await takeControl(queryClient, start + 40_000);
            backend.keep.mockResolvedValueOnce({ until: start + 40_000 });
            backend.navigate.mockImplementation(async () => await new Promise(() => {}));
            await typeAddress();
            // The server moved the lease on (its push never came): the status read names the later end.
            backend.browser = { ...backend.browser!, control: { byYou: true, until: start + 600_000 } };

            await act(async () => {
                await vi.advanceTimersByTimeAsync(93_000);
            });

            expect(backend.oneOffReads).toBeGreaterThan(0);
            expect(screen.getByTitle(CONTROL_VIEW)).toBeTruthy();
            expect(screen.getByRole("alert").textContent).toBe("That page could not be opened.");
            expect(screen.queryByText("Opening the page. This can take up to a minute.")).toBeNull();
            expect(screen.getByRole("button", { name: "Go" })).toHaveProperty("disabled", false);
        });

        it("drops a page's still-loading notice once a new page is asked for", async () => {
            controllable();
            backend.navigate.mockResolvedValueOnce({ error: "The page you opened is still loading.", status: "refused" });
            const answers: ((value: unknown) => void)[] = [];

            backend.navigate.mockImplementationOnce(
                async () =>
                    await new Promise((resolve) => {
                        answers.push(resolve);
                    }),
            );
            const queryClient = mountCard();

            await takeControl(queryClient);
            await typeAddress();
            expect(await screen.findByText("The page you opened is still loading.")).toBeTruthy();

            await typeAddress("https://example.com/other");
            expect(screen.queryByText("The page you opened is still loading.")).toBeNull();
            await act(async () => {
                answers[0]?.({ status: "ok" });
            });
            expect(screen.queryByText("The page you opened is still loading.")).toBeNull();
        });

        it("shows the controlled browser's page: the status's at first, then the one a page load answered, also on taking control again", async () => {
            controllable();
            backend.browser = { ...backend.browser!, currentUrl: "https://example.com/login" };
            backend.navigate.mockResolvedValue({ status: "ok", url: "https://example.com/welcome" });
            const queryClient = mountCard();

            await takeControl(queryClient);
            const address = screen.getByRole("textbox", { name: "Page address" });

            expect(address).toHaveProperty("value", "https://example.com/login");

            await typeAddress("https://example.com/next");

            await vi.waitFor(() => {
                expect(address).toHaveProperty("value", "https://example.com/welcome");
            });
            // The load counts as input: the card renews, and so learns the lease's new end.
            expect(backend.keep.mock.calls.at(-1)?.[0]).toEqual({ claim: "claim-1", threadId: THREAD });
            expect(screen.getByRole("region", { name: "Browser" }).textContent).toContain("https://example.com/welcome");
            expect(screen.getByRole("region", { name: "Browser" }).textContent).not.toContain("https://example.com/login");

            await userEvent.click(screen.getByRole("button", { name: "Hand back" }));
            expect(await screen.findByTitle(READ_ONLY_VIEW)).toBeTruthy();
            await takeControl(queryClient);

            expect(screen.getByRole("textbox", { name: "Page address" })).toHaveProperty("value", "https://example.com/welcome");
        });
    });
});
