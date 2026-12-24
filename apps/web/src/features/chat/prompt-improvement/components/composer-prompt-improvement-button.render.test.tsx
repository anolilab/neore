// @vitest-environment jsdom

/** The improve button shows only where its panel exists: a button that opens nothing is a dead control. */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatIsStreaming: () => {
            return { sseStreamState: undefined };
        },
    };
});

vi.mock("@/features/chat/prompt-improvement/hooks/use-optimizer-style-labels", () => {
    const labels = new Proxy(
        {},
        {
            get: (_target, style) => {
                return { description: "", label: style === "image" ? "Image" : "Basic" };
            },
        },
    );

    return {
        default: () => {
            return { system: labels, user: labels };
        },
    };
});

const IMPROVE_PROMPT = /Improve prompt/;

const { default: ComposerPromptImprovementButton } = await import("./composer-prompt-improvement-button");

beforeEach(() => {
    useChatUIStore.getState().reset();
    useChatUIStore.getState().setComposerText("a cat on a roof");
});

describe("ComposerPromptImprovementButton", () => {
    it("shows once there is text to improve", () => {
        render(<ComposerPromptImprovementButton />);

        expect(screen.getByRole("button", { name: "Improve prompt with AI (Basic)" })).toBeTruthy();
    });

    it("improves with the image style in image mode: named for it, with no style menu to choose another", () => {
        render(<ComposerPromptImprovementButton styleOverride="image" />);

        expect(screen.getByRole("button", { name: "Improve prompt with AI (Image)" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Choose prompt improvement style" })).toBeNull();
    });

    it("is absent where the composer's mode takes no improved prompt", () => {
        render(<ComposerPromptImprovementButton enabled={false} />);

        expect(screen.queryByRole("button", { name: IMPROVE_PROMPT })).toBeNull();
        expect(screen.queryByRole("button", { name: "Choose prompt improvement style" })).toBeNull();
    });
});
