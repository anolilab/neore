/** "Keep this one": what the person is told before, what is sent and held once they agree, and what they read when it does not go through. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import { KeepOne } from "./keep-one";

const state = vi.hoisted(() => {
    return {
        fates: [] as Record<string, unknown>[],
        keep: vi.fn(),
        plan: vi.fn(),
        showError: vi.fn(),
        showSuccess: vi.fn(),
        showWarning: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    keep_one: {
                        getKeepPlan: {
                            queryOptions: (args: unknown, options: object) => {
                                return { ...options, enabled: typeof args === "object", queryFn: state.plan, queryKey: ["plan"] };
                            },
                        },
                        keepOnly: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: state.keep };
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError, showSuccess: state.showSuccess, showWarning: state.showWarning };
});

const REMOVE = { agentLabel: "Codex", branch: "neore/0a1b2c3d", threadId: "codex", will: "remove" };

const ask = async (...plan: Record<string, unknown>[]) => {
    state.plan.mockResolvedValue(plan);
    render(
        <QueryClientProvider client={new QueryClient()}>
            <KeepOne name="Claude (Opus)" threadId="claude" />
        </QueryClientProvider>,
    );

    const user = userEvent.setup();

    expect(state.plan).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Keep this one" }));
    await screen.findByRole("alertdialog", { name: "Keep only Claude (Opus)?" });

    return user;
};
const confirm = () => screen.getAllByRole("button", { name: "Keep this one" }).at(-1) as HTMLButtonElement;

beforeEach(() => {
    vi.clearAllMocks();
    state.keep.mockResolvedValue([{ threadId: "codex", will: "remove" }]);
    usePromptQueueStore.setState({ queues: {} });
});

describe(KeepOne, () => {
    it.each<[string, Record<string, unknown>, string[]]>([
        [
            "its folder is removed",
            REMOVE,
            ["What is not committed is committed to its branch neore/0a1b2c3d, its folder is removed, and the chat is archived."],
        ],
        [
            "the app there is older",
            { ...REMOVE, reason: "outdated", will: "leave" },
            ["Its folder stays: remove it in the Neore window on that computer.", "The Neore app on that computer is too old for this."],
        ],
        ["it has no folder", { ...REMOVE, will: "archive" }, ["It has no folder of its own."]],
        ["the computer is away", { ...REMOVE, reason: "offline", will: "nothing" }, ["Nothing happens to it now.", "The computer could not be reached."]],
    ])("says what happens to another chat when %s, before anything is done", async (_case, fate, sentences) => {
        await ask(fate);

        const { textContent: text } = await screen.findByRole("listitem");

        for (const sentence of sentences) {
            expect(text).toContain(sentence);
        }

        expect(state.keep).not.toHaveBeenCalled();
    });

    it("does nothing when the person cancels, and offers nothing to agree to when nothing would happen", async () => {
        const user = await ask({ ...REMOVE, reason: "locked", will: "nothing" });

        await screen.findByText("Codex");
        expect(confirm().disabled || confirm().getAttribute("aria-disabled") === "true").toBe(true);
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
        expect(state.keep).not.toHaveBeenCalled();
    });

    it("asks once for the chat that is kept, and holds what waits in the others", async () => {
        usePromptQueueStore.getState().enqueue("codex", { attachments: [], heldAt: Date.now(), text: "and then" });

        const user = await ask(REMOVE);

        await screen.findByText("Codex");
        await user.click(confirm());
        await waitFor(() => expect(state.showSuccess).toHaveBeenCalledOnce());

        expect(state.keep.mock.calls.map(([args]) => args as unknown)).toStrictEqual([{ shown: [{ threadId: "codex", will: "remove" }], threadId: "claude" }]);
        expect(usePromptQueueStore.getState().queues.codex).toMatchObject({ items: [{ text: "and then" }], paused: true });
        expect(screen.queryByRole("alertdialog")).toBeNull();
    });

    it("says that not every chat could be ended", async () => {
        state.keep.mockResolvedValue([{ reason: "offline", threadId: "codex", will: "nothing" }]);

        const user = await ask(REMOVE);

        await screen.findByText("Codex");
        await user.click(confirm());
        await waitFor(() => expect(state.showWarning).toHaveBeenCalledOnce());
        expect(state.showSuccess).not.toHaveBeenCalled();
    });

    it.each([
        ["another one is being kept", { data: { code: "OTHER_KEPT" } }, "Another chat of this message is being kept right now. Wait until that is done."],
        ["no answer came", new Error("offline"), "That did not go through. Look at the other chats, then try again."],
    ])("keeps the question open and says so when %s", async (_case, error, said) => {
        state.keep.mockRejectedValue(error);

        const user = await ask(REMOVE);

        await screen.findByText("Codex");
        await user.click(confirm());
        await waitFor(() => expect(state.showError).toHaveBeenCalledWith(said));
        expect(screen.getByRole("alertdialog")).toBeTruthy();
    });
});
