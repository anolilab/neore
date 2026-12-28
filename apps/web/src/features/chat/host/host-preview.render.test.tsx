// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import HostPreview from "./host-preview";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const FRAME_TITLE = /^Preview of port/u;
const UPDATE = /Update the desktop app/u;

const state = vi.hoisted(() => {
    return {
        ask: vi.fn(),
        capabilities: undefined as string[] | undefined,
        entered: [] as unknown[][],
        openWindow: vi.fn(),
        share: undefined as { port: number; seenAt: number; until: number } | null | undefined,
        stop: vi.fn(),
        stopFailed: false,
        tab: undefined as { close: () => void; closed?: boolean } | undefined,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: (date: Date) => date.toISOString().slice(11, 16) },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    preview: {
                        getPreviewShare: { queryOptions: () => undefined },
                        openPreviewView: { mutationOptions: () => "open" },
                        stopPreviewShare: { mutationOptions: () => "stop" },
                    },
                },
            };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: (kind: string) => (kind === "open" ? { mutateAsync: state.ask } : { isError: state.stopFailed, isPending: false, mutate: state.stop }),
        useQuery: () => {
            return { data: state.share };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return {
        hasNativeCapability: (name: string) => state.capabilities?.includes(name) === true,
        isNativeShell: () => state.capabilities !== undefined,
        openNativeSharedPreview: state.openWindow,
    };
});

vi.mock("./host-preview-entry", () => {
    return {
        enterPreview: (answer: { ticket: string }, target: string) => {
            state.entered.push([answer.ticket, target]);
        },
        isPreviewEntry: (action: string) => action === "https://good.example/",
        openPreviewTab: (name: string) => state.tab && Object.assign(state.tab, { name }),
        PREVIEW_DOMAIN: "previews.example",
    };
});

// `delay: null` skips the wait user-event puts between its steps: it waits on a timer that is faked here, and a clock that must stay exact is not to be moved by it.
const person = () => userEvent.setup({ delay: null });

const click = async (name: string) => {
    await person().click(screen.getByRole("button", { name }));
    // The answer to the request for a ticket, and what the card makes of it.
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
    });
};
const shown = () => render(<HostPreview threadId="t1" />);
const frame = () => screen.queryByTitle<HTMLIFrameElement>(FRAME_TITLE);

beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    // Testing Library waits a tick after a user-event call with a timer that is faked here, and only knows how to move jest's clock on: tell it how to move this one, which keeps the clock exact (`shouldAdvanceTime` would not).
    vi.stubGlobal("jest", { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) });
    Object.assign(state, {
        capabilities: undefined,
        entered: [],
        share: { port: 5173, seenAt: NOW, until: NOW + 30 * MINUTE },
        stopFailed: false,
        tab: { close: vi.fn() },
    });
    state.ask.mockReset().mockResolvedValue({ action: "https://good.example/", open: true, ticket: "ticket-1" });
    state.stop.mockReset();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("a shared preview in its chat", () => {
    it("shows nothing without a share, and nothing once its time is over", () => {
        state.share = null;
        const { unmount } = shown();

        expect(screen.queryByRole("heading")).toBeNull();
        unmount();

        state.share = { port: 5173, seenAt: NOW, until: NOW + MINUTE };

        shown();

        expect(screen.getByRole("heading").textContent).toContain("Port 5173");
        act(() => vi.advanceTimersByTime(MINUTE + 15_000));
        expect(screen.queryByRole("heading")).toBeNull();
    });

    it("loads the page into a frame that cannot leave itself, with one ticket, only when the person asks", async () => {
        shown();
        expect(frame()).toBeNull();
        expect(state.ask).not.toHaveBeenCalled();
        await click("Show here");

        expect(frame()?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms");
        expect(frame()?.getAttribute("allow")).toBe("");
        expect(frame()?.hasAttribute("src")).toBe(false);
        expect(state.entered).toEqual([["ticket-1", frame()?.name]]);
        act(() => vi.advanceTimersByTime(MINUTE));
        expect(state.ask).toHaveBeenCalledTimes(1);
        await click("Hide");
        expect(frame()).toBeNull();
    });

    it("opens the tab during the click, and closes it again when the preview cannot be opened", async () => {
        shown();
        await click("Open in a new tab");
        expect(state.entered).toEqual([["ticket-1", (state.tab as unknown as { name: string }).name]]);
        expect(state.tab?.close).not.toHaveBeenCalled();

        state.ask.mockResolvedValue({ open: false });
        await click("Open in a new tab");
        expect(state.tab?.close).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("alert").textContent).toContain("could not be opened");

        state.tab = undefined;
        await click("Open in a new tab");
        expect(screen.getByRole("alert").textContent).toContain("blocked the new tab");
        expect(state.entered).toHaveLength(1);
    });

    it("keeps a ticket that comes after the frame was hidden or the tab was closed: posting it would open another tab", async () => {
        let answer!: (value: { action: string; open: true; ticket: string }) => void;

        // The first ticket is on its way while the frame is hidden; a real click leaves it time to arrive first.
        state.ask.mockReturnValueOnce(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web package's TS lib has no Promise.withResolvers
            new Promise((resolve) => {
                answer = resolve;
            }),
        );
        shown();
        await person().click(screen.getByRole("button", { name: "Show here" }));
        await click("Hide");
        answer({ action: "https://good.example/", open: true, ticket: "ticket-1" });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0);
        });
        state.tab = { close: vi.fn(), closed: true };
        await click("Open in a new tab");
        expect(state.ask).toHaveBeenCalledTimes(2);
        expect(state.entered).toEqual([]);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("sends the ticket to no other address, and takes the frame away when it was not let in", async () => {
        state.ask.mockResolvedValue({ action: "https://evil.example/", open: true, ticket: "ticket-1" });
        shown();
        await click("Show here");
        expect(state.entered).toEqual([]);
        expect(frame()).toBeNull();
        expect(screen.getByRole("alert").textContent).toContain("could not be opened");
    });

    it("says that the computer has gone silent, and enters another share anew", async () => {
        const { rerender } = shown();

        await click("Show here");
        act(() => vi.advanceTimersByTime(3 * MINUTE));
        expect(screen.getByRole("status").textContent).toContain("has not answered for a while");

        state.share = { port: 3000, seenAt: Date.now(), until: Date.now() + 60 * MINUTE };
        rerender(<HostPreview threadId="t1" />);
        expect(screen.queryByRole("status")).toBeNull();
        expect(frame()).toBeNull();
    });

    it("stops the share, and says when that did not work", async () => {
        const { rerender } = shown();

        await click("Stop sharing");
        expect(state.stop).toHaveBeenCalledWith({ threadId: "t1" });
        state.stopFailed = true;
        rerender(<HostPreview threadId="t1" />);
        expect(screen.getByRole("alert").textContent).toContain("Could not stop sharing");
    });

    it("opens in a window of the desktop app, with what it needs to go straight to the other computer", async () => {
        // eslint-disable-next-line sonarjs/no-hardcoded-ip -- a computer on a private network
        const direct = { key: "k", places: [{ address: "10.0.0.1", port: 40_000 }] };

        state.capabilities = ["preview-frames", "preview-window"];
        state.ask.mockResolvedValue({ action: "https://good.example/", direct, open: true, ticket: "ticket-1" });
        state.openWindow.mockReset().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        shown();
        await click("Open in a window");
        expect(state.ask).toHaveBeenCalledWith({ direct: true, threadId: "t1" });
        expect(state.openWindow).toHaveBeenCalledWith({ action: "https://good.example/", direct, port: 5173, ticket: "ticket-1" });
        expect(screen.queryByRole("alert")).toBeNull();
        await click("Open in a window");
        expect(screen.getByRole("alert").textContent).toContain("could not be opened");
    });

    it("offers what the desktop app can do: a frame where it knows of previews, and never a tab", () => {
        state.capabilities = ["preview-frames"];
        const { unmount } = shown();

        expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Show here", "Stop sharing"]);
        unmount();
        state.capabilities = [];
        shown();
        expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual(["Stop sharing"]);
        expect(screen.getByText(UPDATE)).toBeTruthy();
    });
});
