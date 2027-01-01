// @vitest-environment jsdom

/** `<PromptFormDialog>`: what keeps a prompt from being saved is named at its field. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const PLAIN = { filterCapabilities: [], id: "plain", name: "Plain" };
const catalog = vi.hoisted(() => {
    return { loaded: true, models: [] as object[], settled: true };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: String }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { prompts: { functions: {} } } };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: [] };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => vi.fn() };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => catalog.models, useFeatureFlaggedModelsSettled: () => catalog.settled };
});
vi.mock("@/hooks/use-gateway-models", () => {
    return { useGatewayModelsLoaded: () => catalog.loaded };
});
vi.mock("@/components/model-picker", () => {
    return {
        ModelPickerButton: ({ triggerProps }: { triggerProps?: ComponentProps<"button"> }) => (
            <button type="button" {...triggerProps}>
                Pick a model
            </button>
        ),
    };
});
vi.mock("@/features/chat/model-settings/reasoning-effort-selector", () => {
    return { EFFORT_LABEL_MESSAGES: {}, ReasoningEffortSelector: () => null };
});

const { default: PromptFormDialog } = await import("./prompt-form-dialog");

const CONTENT_REQUIRED = /Content is required/u;
const MODEL_FIELD = /Model/u;
const UNAVAILABLE = /no longer available/u;

const prompt = { _id: "p1", content: "Say hello", name: "Greeting" };

const mount = (editingPrompt: object) => {
    const onClose = vi.fn();
    const onSubmit = vi.fn();
    const dialog = () => (
        <PromptFormDialog
            editingPrompt={editingPrompt as ComponentProps<typeof PromptFormDialog>["editingPrompt"]}
            onClose={onClose}
            onSubmit={onSubmit}
            open
        />
    );
    const { rerender } = render(dialog());

    return { onClose, onSubmit, rerender: () => rerender(dialog()) };
};

const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Update Prompt" });

beforeEach(() => {
    Object.assign(catalog, { loaded: true, models: [PLAIN], settled: true });
});

describe("PromptFormDialog", () => {
    it("saves the prompt and closes when Save is clicked", async () => {
        const user = userEvent.setup();
        const { onClose, onSubmit } = mount(prompt);

        await user.type(screen.getByRole("textbox", { name: "Name*" }), "s");
        await user.click(save());

        await waitFor(() => {
            expect(onClose).toHaveBeenCalledOnce();
        });
        expect(onSubmit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "Say hello", name: "Greetings", promptId: "p1" }));
    });

    it("says which fields were emptied", async () => {
        const user = userEvent.setup();
        const { onSubmit } = mount({ ...prompt, description: "Old words", enabledFeatures: [], reasoningEffort: undefined });

        await user.clear(screen.getByRole("textbox", { name: "Description" }));
        await user.click(save());

        await waitFor(() => {
            expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
                expect.objectContaining({ description: null, enabledFeatures: null, model: null, reasoningEffort: null, tags: null, variables: null }),
            );
        });
    });

    it("stays open with what was typed when the prompt could not be saved", async () => {
        const user = userEvent.setup();
        const { onClose, onSubmit } = mount(prompt);

        onSubmit.mockRejectedValue(new Error("offline"));
        await user.type(screen.getByRole("textbox", { name: "Name*" }), "s");
        await user.click(save());

        await waitFor(() => {
            expect(onSubmit).toHaveBeenCalledOnce();
        });
        expect(await screen.findByDisplayValue("Greetings")).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it("names an emptied name and content", async () => {
        const user = userEvent.setup();

        mount(prompt);
        await user.clear(screen.getByRole("textbox", { name: "Name*" }));
        await user.clear(screen.getByRole("textbox", { name: "Content*" }));

        expect(await screen.findByRole("textbox", { description: "Name is required", name: "Name*" })).toBeTruthy();
        expect(await screen.findByRole("textbox", { description: CONTENT_REQUIRED, name: "Content*" })).toBeTruthy();
    });

    it("names a saved effort the model cannot take at the model, once and without an edit, and does not save it", async () => {
        const { onSubmit } = mount({ ...prompt, model: "plain", reasoningEffort: 2 });
        const message = "The model “Plain” does not support a reasoning effort.";

        expect(await screen.findByText(message)).toBeTruthy();
        expect(screen.getByRole("button", { description: message, name: MODEL_FIELD })).toBeTruthy();

        await userEvent.setup().click(save());
        await waitFor(() => {
            expect(save().disabled).toBe(true);
        });
        expect(onSubmit).not.toHaveBeenCalled();
    });

    it("does not call a model gone while the list loads, and saves once it is there", async () => {
        const user = userEvent.setup();

        Object.assign(catalog, { loaded: false, models: [], settled: false });

        const { onSubmit, rerender } = mount({ ...prompt, model: "plain" });

        await user.type(screen.getByRole("textbox", { name: "Name*" }), "s");
        expect(screen.queryByText(UNAVAILABLE)).toBeNull();
        expect(save().disabled).toBe(true);

        Object.assign(catalog, { loaded: true, models: [PLAIN], settled: true });
        rerender();
        await user.click(save());

        await waitFor(() => {
            expect(onSubmit).toHaveBeenCalledOnce();
        });
    });

    it("says that the list could not be loaded, not that the model is gone", async () => {
        Object.assign(catalog, { loaded: false, models: [], settled: true });
        mount({ ...prompt, model: "plain" });

        expect(await screen.findByText("Couldn't load the model list.")).toBeTruthy();
        expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    });
});
