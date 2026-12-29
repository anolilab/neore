// @vitest-environment jsdom
import type { ReactNode, Ref } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeepOne } from "./keep-one";
import { retireNotice, retireText } from "./retire-text";
import { registerWaitingSend } from "./stop-host-chat";

const { focused, front } = vi.hoisted(() => {
    return { focused: vi.fn(), front: { onChange: () => {}, state: "active" } };
});

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    // The element itself stands for its native handle.
    AccessibilityInfo: { setAccessibilityFocus: (handle: number) => focused(handle) },
    AppState: {
        addEventListener: (_event: string, onChange: () => void) => {
            front.onChange = onChange;

            return { remove: () => {} };
        },
        get currentState() {
            return front.state;
        },
    },
    findNodeHandle: (node: unknown) => {
        const handle = node === null ? null : 7;

        return handle;
    },
    Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
        <button disabled={disabled} onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children, ref }: { children: ReactNode; ref?: Ref<HTMLSpanElement> }) => <span ref={ref}>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}) as never);

const REMOVE = { agentLabel: "Codex", branch: "neore/0a1b2c3d", threadId: "t2", will: "remove" };

const client = { mutation: vi.fn(), query: vi.fn() };
const announce = vi.fn();
const mounted: { container?: HTMLElement; root?: ReturnType<typeof createRoot> } = {};

const content = () => mounted.container?.textContent ?? "";
const button = (name: string) => [...mounted.container?.querySelectorAll("button") ?? []].find((entry) => entry.textContent === name);
const press = async (name: string, times = 1) => {
    await act(async () => {
        for (let count = 0; count < times; count += 1) {
            button(name)?.click();
        }

        await Promise.resolve();
    });
};
const ask = async (...plan: unknown[]) => {
    client.query.mockResolvedValue(plan);
    await press("Keep this one");
};

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    vi.clearAllMocks();
    client.mutation.mockResolvedValue([{ threadId: "t2", will: "remove" }]);
    mounted.container = document.createElement("div");
    mounted.root = createRoot(mounted.container);
    act(() => {
        mounted.root?.render(
            <KeepOne announce={announce} client={() => client as never} isDisabled={false} name="Claude (Opus)" nameOf={({ agentLabel }) => agentLabel} threadId="t1" />,
        );
    });
});

afterEach(() => {
    vi.useRealTimers();
    act(() => {
        mounted.root?.unmount();
    });
});

describe(KeepOne, () => {
    it("says what happens to each of the others before anything is done, and nothing is done when the person cancels", async () => {
        await ask(REMOVE, { agentLabel: "Gemini", reason: "outdated", threadId: "t3", will: "leave" });

        expect(content()).toContain("Keep only Claude (Opus)?");
        expect(content()).toContain("What is not committed is committed to its branch neore/0a1b2c3d, its folder is removed, and the chat is archived.");
        expect(content()).toContain("Its folder stays: remove it in the Neore window on that computer. The Neore app on that computer is too old for this.");

        await press("Cancel");

        expect(content()).not.toContain("Codex");
        expect(client.mutation).not.toHaveBeenCalled();
    });

    it("asks once for two presses, never held for later, and gives back what waits in the others", async () => {
        const giveBack = vi.fn();
        const leave = registerWaitingSend("t2", giveBack);

        await ask(REMOVE);
        await press("Keep this one", 2);
        leave();

        expect(client.mutation.mock.calls).toEqual([[expect.anything(), { shown: [{ threadId: "t2", will: "remove" }], threadId: "t1" }, { onlineOnly: true }]]);
        expect(giveBack).toHaveBeenCalledOnce();
        expect(content()).toContain("The others are being ended. Each chat says how it went.");
        expect(announce).toHaveBeenLastCalledWith("The others are being ended. Each chat says how it went.");
    });

    it("says that it looks, takes a screen reader to the question, and says when there is nothing to ask", async () => {
        await ask(REMOVE);

        expect(announce.mock.calls).toEqual([["Looking at the other chats…"]]);
        expect(focused).toHaveBeenCalledExactlyOnceWith(7);

        await press("Cancel");
        await ask();

        expect(announce).toHaveBeenLastCalledWith("There is no other chat left to end.");
        expect(focused).toHaveBeenCalledOnce();
    });

    it("reads the question again when the app comes back to the front, and agrees to what it says then", async () => {
        const comes = async (state: string) => {
            await act(async () => {
                front.state = state;
                front.onChange();
                await Promise.resolve();
            });
        };

        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        await comes("background");
        await comes("active");
        expect(client.query).not.toHaveBeenCalled();

        await ask({ ...REMOVE, reason: "outdated", will: "leave" });
        client.query.mockResolvedValue([REMOVE]);
        await comes("background");
        expect(client.query).toHaveBeenCalledOnce();
        await comes("active");
        expect(client.query).toHaveBeenCalledTimes(2);
        expect(content()).toContain("its folder is removed");
        expect(content()).toContain("What happens to the others has changed. Read it again.");
        expect(announce).toHaveBeenLastCalledWith("What happens to the others has changed. Read it again.");

        // A press on its way was meant for what stood there before.
        await press("Keep this one");
        expect(client.mutation).not.toHaveBeenCalled();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        expect(content()).not.toContain("has changed");

        // Read again with nothing new: nothing is said, and nothing held.
        announce.mockClear();
        await comes("background");
        await comes("active");
        expect(announce).not.toHaveBeenCalled();

        await press("Keep this one");
        expect(client.mutation.mock.calls[0]?.[1]).toEqual({ shown: [{ threadId: "t2", will: "remove" }], threadId: "t1" });
    });

    it("cannot be agreed to when nothing would happen", async () => {
        await ask({ ...REMOVE, reason: "offline", will: "nothing" });

        expect(content()).toContain("Nothing happens to it now. The computer could not be reached.");
        expect(button("Keep this one")?.disabled).toBe(true);
    });

    it.each([
        ["another one is being kept", { data: { code: "OTHER_KEPT" } }, "Another chat of this message is being kept right now."],
        ["no answer came", new Error("offline"), "That did not go through. Look at the other chats, then try again."],
    ])("leaves the question open and says so when %s", async (_case, error, said) => {
        client.mutation.mockRejectedValue(error);
        await ask(REMOVE);
        await press("Keep this one");

        expect(content()).toContain(said);
        expect(content()).toContain("Codex");
    });
});

describe(retireNotice, () => {
    const text = retireText("en");
    const COMMIT = "0123456789abcdef0123456789abcdef01234567";

    it("says where the work is, why a folder stayed, and what the person can do", () => {
        expect(retireNotice({ branch: "neore/x", commit: COMMIT, state: "removed" }, text)).toBe(
            "You kept another chat of this message, so this one's folder was removed. Its work is committed on the branch neore/x (0123456).",
        );
        expect(retireNotice({ commit: COMMIT, reason: "loose_commits", state: "stayed" }, text)).toBe(
            "You kept another chat of this message, so this one was stopped. Its folder was not removed. It holds the commit 0123456, which is on no branch. Put a branch on it there to keep it (git branch saved-0123456 0123456). To try again, press Keep this one in the chat you keep.",
        );
        expect(retireNotice({ branch: "neore/x", commit: COMMIT, reason: "ignored_files", state: "stayed" }, text)).toBe(
            "You kept another chat of this message, so this one was stopped. Its folder was not removed. It holds files that git ignores, such as a .env. They are never committed. Its work is committed on the branch neore/x (0123456). To try again, press Keep this one in the chat you keep.",
        );
        expect(retireNotice({ reason: "outdated", state: "left" }, text)).toContain("Remove it in the Neore window on that computer.");
    });

    it("has every sentence in each language, with what is filled in", () => {
        const holes = (value: string): string[] => (value.match(/\{\w+\}/gu) ?? []).toSorted((a, b) => a.localeCompare(b));

        for (const locale of ["de", "es", "fr", "it", "ja", "pl", "pt", "zh"]) {
            const words = retireText(locale);

            for (const [key, value] of Object.entries(words)) {
                expect([locale, key, holes(value)]).toEqual([locale, key, holes(text[key as keyof typeof text])]);
                expect(value === "" || (value === text[key as keyof typeof text] && key !== "cancel")).toBe(false);
            }
        }
    });
});
