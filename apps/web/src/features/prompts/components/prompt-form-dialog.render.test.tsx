// @vitest-environment jsdom

/** `<PromptFormDialog>`: what keeps a prompt from being saved is named at its field. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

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
    return { default: () => [{ filterCapabilities: [], id: "plain", name: "Plain" }] };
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

const prompt = { _id: "p1", content: "Say hello", name: "Greeting" };

const mount = (editingPrompt: object) => {
    render(
        <PromptFormDialog
            editingPrompt={editingPrompt as ComponentProps<typeof PromptFormDialog>["editingPrompt"]}
            onClose={vi.fn()}
            onSubmit={vi.fn()}
            open
        />,
    );
};

describe("PromptFormDialog", () => {
    it("names an emptied name and content", async () => {
        const user = userEvent.setup();

        mount(prompt);
        await user.clear(screen.getByRole("textbox", { name: "Name*" }));
        await user.clear(screen.getByRole("textbox", { name: "Content*" }));

        expect(await screen.findByRole("textbox", { description: "Name is required", name: "Name*" })).toBeTruthy();
        expect(await screen.findByRole("textbox", { description: CONTENT_REQUIRED, name: "Content*" })).toBeTruthy();
    });

    it("names a saved effort the model cannot take at the model, once", async () => {
        mount({ ...prompt, model: "plain", reasoningEffort: 2 });
        await userEvent.setup().type(screen.getByRole("textbox", { name: "Name*" }), "s");

        expect(await screen.findByText("Model 'Plain' does not support reasoning effort.")).toBeTruthy();
        expect(screen.getByRole("button", { description: "Model 'Plain' does not support reasoning effort.", name: MODEL_FIELD })).toBeTruthy();
    });
});
