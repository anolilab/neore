// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";

import QueueChipOptions from "./queue-chip-options";

const state = vi.hoisted(() => {
    return {
        anonymous: false,
        bot: false,
        model: "chat/model",
        thread: undefined as Record<string, unknown> | null | undefined,
    };
});
const toast = vi.hoisted(() => {
    return { showError: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/ai/models", () => {
    return {
        enabledModelOf: (id: string) => (id.startsWith("image/") ? undefined : { id }),
        isCustomModelId: (id: string | null | undefined) => typeof id === "string" && id.startsWith("custom:"),
    };
});
vi.mock("@/lib/toast", () => toast);
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.anonymous };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { model: state.model, thread: state.thread };
        },
    };
});
vi.mock("./composer-model-selector", () => {
    return {
        useBotThread: () => {
            return { isBotThread: state.bot };
        },
    };
});

// The real pickers need the model list and a menu; each is a row of buttons that pick a fixed value.
const picks = (values: string[], onPick: (value: string) => void) =>
    values.map((value) => (
        <button
            key={value}
            onClick={() => {
                onPick(value);
            }}
            type="button"
        >
            {value}
        </button>
    ));

vi.mock("@/components/model-picker", () => {
    return {
        ModelPickerButton: ({ modelId, onSelect }: { modelId?: string; onSelect?: (id: string) => void }) => (
            <div>
                <span data-testid="model">{modelId}</span>
                {picks(["other/model", "image/model", "chat/model"], (id) => onSelect?.(id))}
            </div>
        ),
    };
});
vi.mock("./composer-search-mode", () => {
    return {
        default: ({ mode, onModeChange }: { mode: string; onModeChange: (mode: "academic" | "chat") => void }) => (
            <div>
                <span data-testid="mode">{mode}</span>
                {picks(["academic", "chat"], (id) => onModeChange(id as "academic" | "chat"))}
            </div>
        ),
    };
});

beforeEach(() => {
    Object.assign(state, { anonymous: false, bot: false, model: "chat/model", thread: { _id: "t", model: "chat/model" } });
    toast.showError.mockReset();
    useModelStore.getState().setSearchMode("chat");
});

describe("a queued message's model and search mode controls", () => {
    it("shows the message's own picks, else the chat's model and the composer's search mode", () => {
        useModelStore.getState().setSearchMode("web");

        const { rerender } = render(<QueueChipOptions onChange={vi.fn()} />);

        expect(screen.getByTestId("model").textContent).toBe("chat/model");
        expect(screen.getByTestId("mode").textContent).toBe("web");

        rerender(<QueueChipOptions model="other/model" onChange={vi.fn()} searchMode="academic" />);

        expect(screen.getByTestId("model").textContent).toBe("other/model");
        expect(screen.getByTestId("mode").textContent).toBe("academic");
    });

    it("hands a pick on with the other pick kept, and leaves the composer alone", () => {
        const onChange = vi.fn();

        render(<QueueChipOptions model="earlier/model" onChange={onChange} searchMode="web" />);
        fireEvent.click(screen.getByRole("button", { name: "other/model" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "other/model", searchMode: "web" });

        fireEvent.click(screen.getByRole("button", { name: "academic" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "earlier/model", searchMode: "academic" });
        expect(useModelStore.getState().searchMode).toBe("chat");
    });

    it("clears a pick that names what the message follows anyway", () => {
        const onChange = vi.fn();

        render(<QueueChipOptions model="other/model" onChange={onChange} searchMode="academic" />);
        fireEvent.click(screen.getByRole("button", { name: "chat/model" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: undefined, searchMode: "academic" });

        fireEvent.click(screen.getByRole("button", { name: "chat" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "other/model", searchMode: undefined });
    });

    it("refuses a model that is not a text model, with a message", () => {
        const onChange = vi.fn();

        render(<QueueChipOptions onChange={onChange} />);
        fireEvent.click(screen.getByRole("button", { name: "image/model" }));

        expect(onChange).not.toHaveBeenCalled();
        expect(toast.showError).toHaveBeenCalledWith("Pick a text model for a queued message.");
    });

    it.each([
        ["a bot's chat", { bot: true }],
        ["a guest's chat", { anonymous: true }],
        ["a switched thread", { thread: { activeAgent: { kind: "model", model: "x" }, model: "chat/model" } }],
        ["an Auto thread", { thread: { autoModel: true, model: "chat/model" } }],
        ["a thread on a paired computer", { thread: { model: "chat/model", runner: "host" } }],
        ["a group chat", { thread: { groupChat: { mode: "round-robin" }, model: "chat/model" } }],
        ["a multi-model chat", { thread: { model: "chat/model", multiChat: true } }],
        ["an image thread", { thread: { mode: "image", model: "chat/model" } }],
        ["a local model's chat", { model: "custom:local" }],
        ["a thread that has not loaded", { thread: undefined }],
    ])("offers no choice in %s, which runs on a model the send does not name", (_name, patch) => {
        Object.assign(state, patch);

        const { container } = render(<QueueChipOptions onChange={vi.fn()} />);

        expect(container.textContent).toBe("");
    });
});
