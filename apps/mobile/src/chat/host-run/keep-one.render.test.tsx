// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeepOne } from "./keep-one";
import { retireNotice, retireText } from "./retire-text";
import { registerWaitingSend } from "./stop-host-chat";

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
        <button disabled={disabled} onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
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

        expect(client.mutation.mock.calls).toEqual([[expect.anything(), { threadId: "t1" }, { onlineOnly: true }]]);
        expect(giveBack).toHaveBeenCalledOnce();
        expect(content()).toContain("The others are being ended. Each chat says how it went.");
        expect(announce).toHaveBeenCalledExactlyOnceWith("The others are being ended. Each chat says how it went.");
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
        expect(retireNotice({ branch: "neore/x", commit: COMMIT, reason: "ignored_files", state: "stayed" }, text)).toBe(
            "You kept another chat of this message, so this one was stopped. Its folder is still on the computer. It holds files that git ignores, such as a .env. They are never committed. Its work is committed on the branch neore/x (0123456). To try again, press Keep this one in the chat you keep.",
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
