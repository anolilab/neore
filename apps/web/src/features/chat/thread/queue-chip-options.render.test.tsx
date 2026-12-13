// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useModelStore } from "@/features/chat/core/stores/model-store";

import QueueChipOptions from "./queue-chip-options";

const FOLLOW_THE_CHAT = /Follow the chat/;

const NO_SKILL = vi.hoisted(() => {
    return { modelId: undefined as string | undefined, retry: vi.fn(), searchMode: false, state: "none" as "failed" | "loading" | "none" | "ready" };
});

const skillLookups = vi.hoisted(() => {
    return { count: 0 };
});

const state = vi.hoisted(() => {
    return { allowed: true, model: "chat/model", skill: NO_SKILL };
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
        staticUnsupportedModels: new Set(["no-tools/model"]),
    };
});
vi.mock("@/lib/toast", () => toast);
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { model: state.model };
        },
    };
});
// Who may carry a pick is `use-queued-model-choice.test.tsx`'s matrix; the chip only hides itself when it says no.
// Which settings a skill sets is read from the person's skills (`use-queued-skill-controls`); here it is what the test says.
vi.mock("./use-queued-skill-controls", () => {
    return {
        default: () => {
            skillLookups.count += 1;

            return state.skill;
        },
    };
});
vi.mock("./use-queued-model-choice", () => {
    return { default: () => state.allowed };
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
        ModelPickerButton: ({
            disabled,
            modelId,
            onSelect,
            singleOnly,
            textOnly,
            triggerProps,
        }: {
            disabled?: boolean;
            modelId?: string;
            onSelect?: (id: string) => void;
            singleOnly?: boolean;
            textOnly?: boolean;
            triggerProps?: { "aria-describedby"?: string };
        }) => (
            <div>
                <span data-testid="model">{modelId}</span>
                <span data-testid="model-disabled">{String(disabled === true)}</span>
                <span data-testid="model-described">{triggerProps?.["aria-describedby"] ?? ""}</span>
                <span data-testid="text-only">{String(textOnly === true)}</span>
                <span data-testid="single-only">{String(singleOnly)}</span>
                {picks(["other/model", "image/model", "chat/model", "no-tools/model"], (id) => onSelect?.(id))}
            </div>
        ),
    };
});
vi.mock("./composer-search-mode", () => {
    return {
        default: ({
            describedBy,
            disabled,
            mode,
            onModeChange,
        }: {
            describedBy?: string;
            disabled?: boolean;
            mode: string;
            onModeChange: (mode: "academic" | "chat") => void;
        }) => (
            <div>
                <span data-testid="mode">{mode}</span>
                <span data-testid="mode-described">{describedBy ?? ""}</span>
                <span data-testid="mode-disabled">{String(disabled === true)}</span>
                {picks(["academic", "chat"], (id) => onModeChange(id as "academic" | "chat"))}
            </div>
        ),
    };
});

beforeEach(() => {
    Object.assign(state, { allowed: true, model: "chat/model", skill: NO_SKILL });
    toast.showError.mockReset();
    useModelStore.getState().setSearchMode("chat");
});

describe("a queued message's model and search mode controls", () => {
    it("shows the message's own picks, else the chat's model and the composer's search mode", () => {
        useModelStore.getState().setSearchMode("web");

        const { rerender } = render(<QueueChipOptions draft="go" onChange={vi.fn()} />);

        expect(screen.getByTestId("model").textContent).toBe("chat/model");
        expect(screen.getByTestId("mode").textContent).toBe("web");

        rerender(<QueueChipOptions draft="go" model="other/model" onChange={vi.fn()} searchMode="academic" />);

        expect(screen.getByTestId("model").textContent).toBe("other/model");
        expect(screen.getByTestId("mode").textContent).toBe("academic");
    });

    it("hands a pick on with the other pick kept, and leaves the composer alone", () => {
        const onChange = vi.fn();

        render(<QueueChipOptions draft="go" model="earlier/model" onChange={onChange} searchMode="web" />);
        fireEvent.click(screen.getByRole("button", { name: "other/model" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "other/model", searchMode: "web" });

        fireEvent.click(screen.getByRole("button", { name: "academic" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "earlier/model", searchMode: "academic" });
        expect(useModelStore.getState().searchMode).toBe("chat");
    });

    it("keeps a pick that names what the chat has now, and lets the reset button follow the chat again", () => {
        const onChange = vi.fn();

        const { rerender } = render(<QueueChipOptions draft="go" onChange={onChange} />);

        // Nothing is pinned yet, so there is nothing to reset.
        expect(screen.queryByRole("button", { name: FOLLOW_THE_CHAT })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "chat/model" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "chat/model", searchMode: undefined });

        fireEvent.click(screen.getByRole("button", { name: "chat" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: undefined, searchMode: "chat" });

        rerender(<QueueChipOptions draft="go" model="chat/model" onChange={onChange} searchMode="chat" />);
        fireEvent.click(screen.getByRole("button", { name: FOLLOW_THE_CHAT }));

        expect(onChange).toHaveBeenLastCalledWith({});
    });

    it("refuses a model that is not a text model, with a message", () => {
        const onChange = vi.fn();

        render(<QueueChipOptions draft="go" onChange={onChange} />);
        fireEvent.click(screen.getByRole("button", { name: "image/model" }));

        expect(onChange).not.toHaveBeenCalled();
        expect(toast.showError).toHaveBeenCalledWith("Pick a text model for a queued message.");
    });

    it("takes one model only, so the picker's Parallel tab is not offered", () => {
        render(<QueueChipOptions draft="go" onChange={vi.fn()} />);

        expect(screen.getByTestId("single-only").textContent).toBe("true");
    });

    it("pins Chat for a model that cannot call tools, and offers no other search mode with it", () => {
        const onChange = vi.fn();

        const { rerender } = render(<QueueChipOptions draft="go" model="earlier/model" onChange={onChange} searchMode="web" />);

        fireEvent.click(screen.getByRole("button", { name: "no-tools/model" }));

        expect(onChange).toHaveBeenLastCalledWith({ model: "no-tools/model", searchMode: "chat" });

        rerender(<QueueChipOptions draft="go" model="no-tools/model" onChange={onChange} searchMode="web" />);

        expect(screen.getByTestId("mode").textContent).toBe("chat");
        expect(screen.getByTestId("mode-disabled").textContent).toBe("true");

        // The chat's own model counts too, when the message names none.
        state.model = "no-tools/model";
        rerender(<QueueChipOptions draft="go" onChange={onChange} />);

        expect(screen.getByTestId("mode-disabled").textContent).toBe("true");
    });

    it("disables only what the message's skill sets, and says so: its model, its search mode, or both", () => {
        const { rerender } = render(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.queryByRole("status")).toBeNull();
        expect(screen.getByTestId("model-disabled").textContent).toBe("false");
        expect(screen.getByTestId("mode-disabled").textContent).toBe("false");

        state.skill = { ...NO_SKILL, modelId: "skill/model", state: "ready" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByRole("status").textContent).toBe("This skill sets the model.");
        expect(screen.getByTestId("model-disabled").textContent).toBe("true");
        expect(screen.getByTestId("mode-disabled").textContent).toBe("false");

        state.skill = { ...NO_SKILL, searchMode: true, state: "ready" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByRole("status").textContent).toBe("This skill sets the search mode.");
        expect(screen.getByTestId("model-disabled").textContent).toBe("false");
        expect(screen.getByTestId("mode-disabled").textContent).toBe("true");

        state.skill = { ...NO_SKILL, modelId: "skill/model", searchMode: true, state: "ready" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByRole("status").textContent).toBe("This skill sets the model and search mode.");
    });

    it("announces a lock change as it happens, and ties each locked control to the note that says why", () => {
        const { rerender } = render(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        // Nothing is locked: no note, and nothing for a control to point at.
        expect(screen.queryByRole("status")).toBeNull();
        expect(screen.getByTestId("model-described").textContent).toBe("");

        state.skill = { ...NO_SKILL, modelId: "skill/model", state: "ready" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        // The note is a live region, so the lock is announced when it appears; the locked control is described by it.
        const note = screen.getByRole("status");

        expect(note.getAttribute("id")).toBeTruthy();
        expect(screen.getByTestId("model-described").textContent).toBe(note.getAttribute("id"));
        expect(screen.getByTestId("mode-described").textContent).toBe("");

        state.skill = { ...NO_SKILL, searchMode: true, state: "ready" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByTestId("mode-described").textContent).toBe(screen.getByRole("status").getAttribute("id"));
        expect(screen.getByTestId("model-described").textContent).toBe("");
    });

    it("holds both picks back while the skill's settings are read, and after a failed read offers a retry", () => {
        state.skill = { ...NO_SKILL, searchMode: true, state: "loading" };

        const { rerender } = render(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByRole("status").textContent).toBe("Checking which settings this skill sets.");
        expect(screen.getByTestId("model-disabled").textContent).toBe("true");
        expect(screen.getByTestId("mode-disabled").textContent).toBe("true");

        state.skill = { ...NO_SKILL, retry: vi.fn(), searchMode: true, state: "failed" };
        rerender(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByRole("status").textContent).toBe("Could not read this skill's settings.");
        expect(screen.getByTestId("model-disabled").textContent).toBe("true");

        fireEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.skill.retry).toHaveBeenCalledOnce();
    });

    it("keeps a search mode choosable when a skill's own model can call tools, though the chat's model cannot", () => {
        state.model = "no-tools/model";
        state.skill = { ...NO_SKILL, modelId: "skill/model", state: "ready" };

        render(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(screen.getByTestId("mode-disabled").textContent).toBe("false");
    });

    it("lists text models only", () => {
        render(<QueueChipOptions draft="go" onChange={vi.fn()} />);

        expect(screen.getByTestId("text-only").textContent).toBe("true");
    });

    it("offers nothing in a chat that may not carry a pick", () => {
        state.allowed = false;
        skillLookups.count = 0;

        const { container } = render(<QueueChipOptions draft="/review the diff" onChange={vi.fn()} />);

        expect(container.textContent).toBe("");
        // No picker, so no skill list is read for it.
        expect(skillLookups.count).toBe(0);
    });
});
