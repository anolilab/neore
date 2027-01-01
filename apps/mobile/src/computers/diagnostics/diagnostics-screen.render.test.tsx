// @vitest-environment jsdom

/**
 * The phone's Diagnostics screen: it asks a computer only while it is in the front, names what slows it down without the title of a locked chat, asks
 * before it stops anything, and says why there are no figures.
 */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line import/no-relative-packages -- the one file that ties what a computer signs to what a screen reads
import answers from "../../../../../packages/device-core/tests/common/usage_answers.json";
import { DiagnosticsScreen } from "./diagnostics-screen";
import { formatMemory, formatShare } from "./format";
import { diagnosticsText } from "./text";

interface AlertButton {
    onPress?: () => void;
    text: string;
}

const harness = vi.hoisted(() => {
    return {
        alerts: [] as { buttons: AlertButton[]; message?: string; title: string }[],
        appState: "active",
        asked: [] as unknown[],
        chats: [] as unknown[],
        computers: [] as unknown[],
        dropped: [] as string[],
        isFocused: true,
        options: [] as unknown[],
        problem: undefined as string | undefined,
        refusal: undefined as string | undefined,
        stopOutcome: "ended",
        stops: [] as unknown[],
    };
});

const stable = vi.hoisted(() => {
    return {
        client: undefined as unknown,
        offline: { refreshTick: 0, reportRead: () => {} },
        session: { hasToken: true, status: "signed-in" },
        writeControl: { disabled: false, reason: undefined as string | undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Alert: {
        alert: (title: string, message?: string, buttons: AlertButton[] = []) => {
            harness.alerts.push({ buttons, message, title });
        },
    },
    AppState: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        get currentState() {
            return harness.appState;
        },
    },
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({ Stack: { Screen: () => null }, useIsFocused: () => harness.isFocused } as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => stable.session } as never));

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(import("@/lib/lunora"), () => ({ getClient: () => stable.client } as never));

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.writeControl } as never));

const text = diagnosticsText("en");

/** The server: a question is answered at the first look. */
const client = {
    mutation: async (_ref: unknown, args: { callId?: string; force?: boolean; view?: string }, options: unknown) => {
        harness.options.push(options);

        if (args.callId !== undefined) {
            harness.dropped.push(args.callId);

            return null;
        }

        if (harness.refusal !== undefined) {
            throw Object.assign(new Error("refused"), { data: { code: harness.refusal } });
        }

        if (args.view === undefined) {
            harness.stops.push(args);

            return { callId: "stop" };
        }

        harness.asked.push(args);

        return { callId: args.view };
    },
    query: async (_ref: unknown, args: { callId?: string; sessionIds?: string[] }) => {
        if (args.sessionIds !== undefined) {
            return harness.chats;
        }

        if (args.callId === undefined) {
            return harness.computers;
        }

        if (harness.problem !== undefined) {
            return { problem: harness.problem };
        }

        if (args.callId === "stop") {
            return { answer: JSON.stringify({ kind: "stop", outcome: harness.stopOutcome }) };
        }

        return { answer: JSON.stringify(args.callId === "now" ? answers.now : { ...answers.past, period: args.callId }) };
    },
};

describe(DiagnosticsScreen, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const content = () => mounted.container.textContent ?? "";
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => entry.getAttribute("aria-label") === label);
    /** A question, the half second before the first look at its answer, and what the screen draws of it. */
    const settle = async (ms = 600) => {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
        });
    };
    const press = async (label: string) => {
        act(() => button(label)?.click());
        await settle();
    };
    const open = async () => {
        act(() => {
            mounted.root.render(createElement(DiagnosticsScreen));
        });
        await settle();
        await settle();
    };

    beforeEach(() => {
        vi.useFakeTimers();
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        Object.assign(harness, {
            alerts: [],
            appState: "active",
            asked: [],
            chats: [
                { agentLabel: "Claude Code", sessionId: "s-tests", threadId: "t1", title: "Fix flaky checkout test" },
                { agentLabel: "Codex", isLocked: true, sessionId: "s-left", threadId: "t2" },
            ],
            computers: [{ _id: "d1", lastSeenAt: Date.now(), name: "Studio Mac", updateRequired: false }],
            dropped: [],
            isFocused: true,
            options: [],
            problem: undefined,
            refusal: undefined,
            stopOutcome: "ended",
            stops: [],
        });
        stable.client = client;
        stable.writeControl = { disabled: false, reason: undefined };
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
        vi.useRealTimers();
    });

    it("says what slows the computer down, and never the title of a locked chat", async () => {
        await open();

        expect(content()).toContain(text.memoryLow);
        expect(content()).toContain("“Fix flaky checkout test” uses the most.");
        expect(content()).toContain("Claude Code, working");
        expect(content()).toContain("5 GB · 33 %");
        expect(content()).toContain("node 4 GB, claude 1 GB");
        expect(content()).toContain(text.lockedChat);
        expect(content()).toContain(text.leftDetail);
        expect(harness.asked).toStrictEqual([{ deviceId: "d1", view: "now" }]);
        // What was read does not stay on the server either, and no question is held back for later.
        expect(harness.dropped).toStrictEqual(["now"]);
        expect(harness.options.every((options) => (options as { onlineOnly?: boolean }).onlineOnly === true)).toBe(true);
    });

    it("asks nothing while another screen is open over it", async () => {
        harness.isFocused = false;
        await open();
        await settle(10_000);

        expect(harness.asked).toStrictEqual([]);
    });

    it("stays with the computer it shows when another one is seen later", async () => {
        const seen = (mac: number, attic: number) => [
            { _id: "d1", lastSeenAt: Date.now() - mac, name: "Studio Mac" },
            { _id: "d2", lastSeenAt: Date.now() - attic, name: "Attic" },
        ];

        harness.computers = seen(0, 20_000);
        await open();
        harness.computers = seen(20_000, 0);
        await settle(16_000);
        harness.asked = [];
        await settle(5000);

        expect(harness.asked).toContainEqual({ deviceId: "d1", view: "now" });
        expect(harness.asked).not.toContainEqual({ deviceId: "d2", view: "now" });
    });

    it("asks again while it is seen, and not in the background", async () => {
        await open();
        await settle(5000);
        expect(harness.asked.length).toBeGreaterThan(1);

        act(() => {
            mounted.root.unmount();
        });
        mounted.root = createRoot(mounted.container);
        harness.asked = [];
        harness.appState = "background";
        await open();
        await settle(10_000);
        expect(harness.asked).toStrictEqual([]);
    });

    it("asks before it stops a chat, and again before it forces", async () => {
        await open();
        harness.stopOutcome = "running";
        await press("Stop Fix flaky checkout test");

        expect(harness.stops).toStrictEqual([]);
        expect(harness.alerts[0]?.title).toBe("Stop “Fix flaky checkout test”?");

        act(() => harness.alerts[0]?.buttons.at(-1)?.onPress?.());
        await settle();
        expect(harness.stops).toStrictEqual([{ deviceId: "d1", force: false, sessionId: "s-tests" }]);
        expect(harness.alerts[1]).toMatchObject({ message: `Fix flaky checkout test: ${text.forceDescription}`, title: text.forceTitle });

        harness.stopOutcome = "ended";
        act(() => harness.alerts[1]?.buttons.at(-1)?.onPress?.());
        await settle();
        expect(harness.stops[1]).toStrictEqual({ deviceId: "d1", force: true, sessionId: "s-tests" });
        expect(harness.alerts).toHaveLength(2);
    });

    it("stops nothing while the server cannot be written to", async () => {
        stable.writeControl = { disabled: true, reason: "Unavailable offline." };
        await open();

        expect(button("Stop Fix flaky checkout test")?.disabled).toBe(true);
        expect(content()).toContain("Unavailable offline.");
    });

    it("shows when the computer was slow and because of what", async () => {
        await open();
        await press(text.history);
        await settle();

        expect(harness.asked).toContainEqual({ deviceId: "d1", view: "day" });
        expect(content()).toContain("Slow times: 1");
        expect(content()).toContain("“Fix flaky checkout test” used the most. Other apps used more than Neore.");
        expect(content()).toContain("Heaviest programs: node");

        await press(text.past.week);
        expect(harness.asked).toContainEqual({ deviceId: "d1", view: "week" });
    });

    it("says why there are no figures, and shows them once there are", async () => {
        harness.refusal = "DEVICE_OUTDATED";
        await open();
        expect(content()).toContain(text.failure.outdated);

        harness.refusal = undefined;
        harness.problem = "unreachable";
        await press(text.retry);
        expect(content()).toContain(text.failure.unreachable);

        harness.problem = undefined;
        await press(text.retry);
        expect(content()).toContain(text.memoryLow);
        expect(content()).not.toContain(text.failure.unreachable);
    });

    it("offers the person's own computers, not their servers or their browser", async () => {
        harness.computers = [
            { _id: "d1", lastSeenAt: Date.now(), name: "Studio Mac" },
            { _id: "d2", lastSeenAt: 1, name: "Attic" },
            { _id: "d3", lastSeenAt: Date.now(), name: "build-box", transport: "ssh", viaDeviceId: "d1" },
            { _id: "d4", lastSeenAt: Date.now(), name: "Chrome", transport: "extension" },
        ];
        await open();

        expect(button("Studio Mac")).toBeDefined();
        expect(button("Attic (offline)")).toBeDefined();
        expect(content()).not.toContain("build-box");
        expect(content()).not.toContain("Chrome");

        await press("Attic (offline)");
        expect(harness.asked.at(-1)).toStrictEqual({ deviceId: "d2", view: "now" });
    });
});

describe("the figures", () => {
    it("are written as on the web: memory in the unit a person knows, a share never rounded up", () => {
        expect(formatMemory(50 * 1024)).toBe("50 MB");
        expect(formatMemory(1.55 * 1024 ** 2)).toBe("1.6 GB");
        expect(formatShare(0.0009)).toBe("0 %");
        expect(formatShare(0.0199)).toBe("1.9 %");
        expect(formatShare(0.339)).toBe("33 %");
    });
});
