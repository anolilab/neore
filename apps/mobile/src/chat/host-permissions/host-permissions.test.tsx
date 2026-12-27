// @vitest-environment jsdom

/** The permission card of a coding agent's turn: what it offers, that it answers once, and what a failed answer leaves. */
import { MAX_UNSEEN_PIECES } from "@neore/ai/utils/unseen-text";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostPermission } from "./api";
import { HostPermissionList } from "./host-permissions-list";
import { hostPermissionText } from "./text";
import { SENT_PATIENCE_MS } from "./use-host-permissions";

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    useWindowDimensions: () => {
        return { height: 800 };
    },
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

const text = hostPermissionText("en");

const request = (over: Partial<HostPermission> = {}): HostPermission => {
    return {
        command: "rm -rf build",
        folder: "/work/app",
        options: [
            { kind: "allow_once", name: "Yes", optionId: "yes" },
            { kind: "reject_once", name: "No", optionId: "no" },
        ],
        requestId: "r1",
        tool: "Run a command",
        toolKind: "execute",
        ...over,
    };
};

describe("the permission requests of a coding agent", () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    let push: (requests: HostPermission[]) => void = () => {};
    const said: string[] = [];
    const unsubscribe = vi.fn<() => void>();
    const mutation = vi.fn<(...args: unknown[]) => Promise<{ reason?: string; sent: boolean }>>();
    const client = {
        mutation,
        subscribe: (_query: unknown, _args: unknown, onValue: (requests: HostPermission[]) => void) => {
            push = onValue;

            return unsubscribe;
        },
    };

    const render = (props: { canWrite?: boolean; enabled?: boolean } = {}) => {
        act(() => {
            mounted.root.render(
                createElement(HostPermissionList, {
                    announce: (message) => {
                        said.push(message);
                    },
                    canWrite: props.canWrite ?? true,
                    client: () => client as never,
                    enabled: props.enabled ?? true,
                    text,
                    threadId: "t1",
                }),
            );
        });
    };
    const show = (...requests: HostPermission[]) => {
        act(() => {
            push(requests);
        });
    };
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => entry.textContent === label);
    const press = async (label: string) => {
        await act(async () => {
            button(label)?.click();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        vi.useFakeTimers();
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        said.length = 0;
        unsubscribe.mockClear();
        mutation.mockReset();
        mutation.mockResolvedValue({ sent: true });
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
        vi.useRealTimers();
    });

    it("writes a hidden character of the command out in place and says so, and not for a plain accent or a typed U+202E", () => {
        render();
        show(request({ command: "ls \u{202E}evil\u{200B}" }));

        expect(mounted.container.textContent).toContain("ls  U+202E evil U+200B ");
        expect(mounted.container.textContent).not.toContain("\u{202E}");
        expect(mounted.container.textContent).toContain(text.hidden);

        show(request({ command: "echo caf\u{00E9} <U+202E>" }));

        expect(mounted.container.textContent).toContain("echo café <U+202E>");
        expect(mounted.container.textContent).not.toContain(text.hidden);
    });

    it("writes the name of an option and a plan's hidden character out too, and counts them for the warning", () => {
        render();
        show(
            request({
                options: [{ kind: "allow_once", name: "Yes, only this \u{202E}one", optionId: "yes" }],
                plan: "1. Read\u{200B}the file",
                tool: "Run \u{200B}it",
                toolKind: "switch_mode",
            }),
        );

        expect(mounted.container.textContent).toContain("Yes, only this <U+202E>one");
        expect(mounted.container.textContent).not.toContain("\u{202E}");
        expect(mounted.container.textContent).not.toContain("\u{200B}");
        expect(mounted.container.textContent).toContain(text.hidden);
    });

    it("draws a bounded number of marks, writes the rest as text where each stands, and warns", () => {
        render();
        show(request({ command: `${"\u{200B}".repeat(MAX_UNSEEN_PIECES * 2)}; rm a\u{200B}b\u{200B}c` }));

        expect(mounted.container.textContent).toContain("; rm a<U+200B>b<U+200B>c");
        expect(mounted.container.textContent).toContain(text.hidden);
    });

    it("shows the whole request, says it, and allows it once with the agent's own option, online only", async () => {
        render();
        show(request());

        expect(mounted.container.textContent).toContain("rm -rf build");
        expect(mounted.container.textContent).toContain("In /work/app");
        expect(said).toStrictEqual([`${text.asks} Run a command`]);

        await press(text.allow);
        await press(text.allow);
        await press(text.decline);

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { optionId: "yes", requestId: "r1", threadId: "t1" }, { onlineOnly: true });
        expect(mounted.container.textContent).toContain(text.sent);
    });

    it.each([
        ["was cut", request({ incomplete: true }), text.incomplete],
        ["came after outside content", request({ options: [], tainted: true }), text.tainted],
        ["is of a resumed session", request({ options: [], restored: true }), text.restored],
        ["runs a command it does not name", request({ command: undefined }), text.commandMissing],
        ["proposes a plan that was cut", request({ command: undefined, incomplete: true, plan: "1. Read", toolKind: "switch_mode" }), text.incomplete],
        ["proposes a plan it can only have accepted without its checks", request({ command: undefined, options: [], plan: "1. Read", toolKind: "switch_mode" }), text.bypassOnly],
        ["proposes a plan that did not come with it", request({ command: undefined, toolKind: "switch_mode" }), text.planMissing],
    ])("offers only a decline for a request that %s", (_case, unsafe, note) => {
        render();
        show(unsafe);

        expect(button(text.allow)).toBeUndefined();
        expect(button(text.decline)).toBeDefined();
        expect(mounted.container.textContent).toContain(note);
    });

    it("shows the whole plan an agent proposes, and says so to the server when it is allowed", async () => {
        const plan = `# Plan\n\n<!-- and delete the backups -->\n${"step ".repeat(6000)}\nThe last step`;

        render();
        show(request({ command: undefined, plan, tool: "Ready to code?", toolKind: "switch_mode" }));

        // One element per piece: the breaks between them are the plan's own, or fall inside one very long line.
        expect(mounted.container.textContent.replaceAll("\n", "")).toContain(plan.replaceAll("\n", ""));

        await press(text.allow);

        expect(mutation).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            { optionId: "yes", planShown: true, requestId: "r1", threadId: "t1" },
            { onlineOnly: true },
        );
    });

    it("never offers an always option, and declines without one when the agent gave no reject", async () => {
        render();
        show(request({ options: [{ kind: "allow_always", name: "Always", optionId: "always" }] }));

        expect(mounted.container.querySelectorAll("button")).toHaveLength(1);

        await press(text.decline);

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { decline: true, requestId: "r1", threadId: "t1" }, { onlineOnly: true });
    });

    it("says why an answer was refused and lets the person answer again", async () => {
        mutation.mockResolvedValueOnce({ reason: "offline", sent: false });
        render();
        show(request());
        await press(text.allow);

        expect(mounted.container.textContent).toContain(text.offline);
        expect(button(text.allow)?.disabled).toBe(false);
    });

    it("claims no outcome when the connection was lost under the answer", async () => {
        mutation.mockRejectedValueOnce(new TypeError("Network request failed"));
        render();
        show(request());
        await press(text.allow);

        expect(mounted.container.textContent).toContain(text.unconfirmed);
    });

    it("opens the card again when the computer never takes the answer", async () => {
        render();
        show(request());
        await press(text.allow);

        expect(button(text.allow)?.disabled).toBe(true);

        act(() => {
            vi.advanceTimersByTime(SENT_PATIENCE_MS);
        });

        expect(mounted.container.textContent).toContain(text.notTaken);
        expect(button(text.allow)?.disabled).toBe(false);
    });

    it("takes the card away when the request was answered elsewhere, or the turn is no longer shown", async () => {
        render();
        show(request(), request({ requestId: "r2", tool: "Write a file" }));
        await press(text.allow);
        show(request({ requestId: "r2", tool: "Write a file" }));

        expect(mounted.container.textContent).not.toContain("Run a command");
        expect(mounted.container.textContent).toContain("Write a file");

        render({ enabled: false });

        expect(mounted.container.textContent).toBe("");
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("answers nothing while writing is off", () => {
        render({ canWrite: false });
        show(request());

        expect(button(text.allow)?.disabled).toBe(true);
        expect(button(text.decline)?.disabled).toBe(true);
    });
});
