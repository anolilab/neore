// @vitest-environment jsdom

/** When the commit action is offered in a chat's header: only with the rollout on, for a chat on a computer, to its owner, never for a locked chat. */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HostCommitEntry } from "./host-commit-entry";

interface ScreenOptions {
    headerRight?: () => ReactNode;
}

const probe = vi.hoisted(() => {
    return {
        flagAskedFor: vi.fn<(isEnabled: boolean) => void>(),
        followed: vi.fn<(threadId: string | undefined) => void>(),
        gate: { isAllowed: true, isOn: true },
        screenOptions: vi.fn<(options: ScreenOptions) => void>(),
    };
});

// eslint-disable-next-line no-restricted-syntax -- the rollout comes from the server, absent here
vi.mock(
    import("./use-is-direct-commit-on"),
    () =>
        ({
            useIsDirectCommitOn: (isEnabled: boolean) => {
                probe.flagAskedFor(isEnabled);

                return probe.gate.isOn && isEnabled;
            },
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- the chat is read live from the server, absent here
vi.mock(
    import("./use-can-commit-thread"),
    () =>
        ({
            useCanCommitThread: (_client: unknown, _accountId: unknown, threadId: string | undefined) => {
                probe.followed(threadId);

                return probe.gate.isAllowed && threadId !== undefined;
            },
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- the sheet is checked on its own
vi.mock(import("./commit-sheet"), () => ({ CommitSheet: () => <p>sheet</p> }) as never);

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    Pressable: ({ accessibilityLabel, accessibilityRole, children, onPress }: { accessibilityLabel?: string; accessibilityRole?: string; children?: ReactNode; onPress?: () => void }) => (
        <button aria-label={accessibilityLabel} data-role={accessibilityRole} onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator: the header is drawn in place
vi.mock(import("expo-router"), () => ({
    Stack: {
        Screen: ({ options }: { options: ScreenOptions }) => {
            probe.screenOptions(options);

            return <header>{options.headerRight?.()}</header>;
        },
    },
} as never));

describe(HostCommitEntry, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const stopFollowing = vi.fn<() => void>();
    const client = () =>
        ({
            action: vi.fn(),
            mutation: vi.fn(),
            query: vi.fn().mockResolvedValue({ continueCursor: "", isDone: true, page: [] }),
            subscribe: vi.fn().mockReturnValue(stopFollowing),
        }) as never;

    /** `null` is a chat that cannot be read yet. */
    const render = ({ isHostChat = true, threadId = "t1" }: { isHostChat?: boolean; threadId?: string | null } = {}) => {
        act(() => {
            mounted.root.render(createElement(HostCommitEntry, { accountId: "u1", canWrite: true, client, isHostChat, threadId: threadId ?? undefined }));
        });
    };
    const action = () => mounted.container.querySelector("button[aria-label='Commit and open a pull request']") as HTMLButtonElement | null;

    /** What the header was last told: the button, or nothing. */
    const lastHeaderRight = () => probe.screenOptions.mock.lastCall?.[0].headerRight;

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.clearAllMocks();
        probe.gate.isAllowed = true;
        probe.gate.isOn = true;
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("offers the action in the header of a chat on a computer, to its owner, with the rollout on, and opens the sheet on a press", () => {
        render();

        expect(action()?.dataset.role).toBe("button");
        expect(action()?.textContent).toBe("Commit");
        expect(probe.flagAskedFor).toHaveBeenLastCalledWith(true);
        expect(probe.followed).toHaveBeenLastCalledWith("t1");
        expect(mounted.container.textContent).not.toContain("sheet");

        act(() => {
            action()?.click();
        });

        expect(mounted.container.textContent).toContain("sheet");
    });

    it("is hidden while the rollout is off for the account, the way the web hides it, and follows no chat", () => {
        probe.gate.isOn = false;
        render();

        expect(action()).toBeNull();
        expect(lastHeaderRight()).toBeUndefined();
        expect(probe.followed).toHaveBeenLastCalledWith(undefined);
    });

    it("is hidden in a cloud chat, which has no computer to commit on, and asks the server nothing for it", () => {
        render({ isHostChat: false });

        expect(action()).toBeNull();
        expect(lastHeaderRight()).toBeUndefined();
        expect(probe.flagAskedFor).toHaveBeenLastCalledWith(false);
        expect(probe.followed).toHaveBeenLastCalledWith(undefined);
    });

    it("is hidden before the chat can be read", () => {
        render({ threadId: null });

        expect(action()).toBeNull();
        expect(lastHeaderRight()).toBeUndefined();
    });

    it("is hidden for someone who is not the chat's owner, and for a locked chat", () => {
        probe.gate.isAllowed = false;
        render();

        expect(action()).toBeNull();
        expect(lastHeaderRight()).toBeUndefined();
        expect(mounted.container.textContent).toBe("");
    });

    it("takes the button out of the header, and the sheet off the screen, when the chat stops qualifying while it is open", () => {
        render();
        act(() => {
            action()?.click();
        });

        expect(mounted.container.textContent).toContain("sheet");
        expect(lastHeaderRight()).toBeDefined();

        probe.gate.isAllowed = false;
        render();

        // The screen's options stay in place when this goes, so it must say "no button" itself.
        expect(lastHeaderRight()).toBeUndefined();
        expect(mounted.container.textContent).toBe("");
    });

    it("starts afresh for another chat", () => {
        render();
        act(() => {
            action()?.click();
        });

        expect(mounted.container.textContent).toContain("sheet");

        render({ threadId: "t2" });

        expect(mounted.container.textContent).not.toContain("sheet");
        expect(probe.followed).toHaveBeenLastCalledWith("t2");
    });
});
