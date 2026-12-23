// @vitest-environment jsdom

/** The improver's Apply puts the model's rewrite into the composer marked: sent, it is not the person's own words. */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import usePromptImprovementStore from "@/features/chat/prompt-improvement/stores/prompt-improvement-store";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id }, t };
        },
    };
});

vi.mock("@/features/chat/prompt-improvement/hooks/use-optimizer-style-labels", () => {
    const labels = new Proxy(
        {},
        {
            get: () => {
                return { description: "", label: "" };
            },
        },
    );

    return {
        default: () => {
            return { system: labels, user: labels };
        },
    };
});

const improver = vi.hoisted(() => {
    return { improvePrompt: vi.fn(async (..._args: unknown[]) => "A red kite over a calm sea at dusk"), iterate: vi.fn() };
});

vi.mock("@/features/chat/prompt-improvement/hooks/use-prompt-improvement", () => {
    return {
        default: () => improver,
    };
});

const { default: PromptImprovementPanel } = await import("./prompt-improvement-panel");

beforeEach(() => {
    improver.improvePrompt.mockClear();
    useChatUIStore.getState().reset();
    usePromptImprovementStore.getState().open("draft a reply", undefined);
    usePromptImprovementStore.getState().addImprovedPrompt("Draft a short, polite reply that declines the meeting.");
});

describe("PromptImprovementPanel", () => {
    it("improves with the person's chosen style, as the text chat does", async () => {
        usePromptImprovementStore.getState().setStyle("professional");
        render(<PromptImprovementPanel />);

        fireEvent.click(screen.getByRole("button", { name: "Improve" }));

        await waitFor(() => expect(improver.improvePrompt).toHaveBeenCalledWith("draft a reply", expect.objectContaining({ style: "professional" })));
    });

    it("improves with the image style in image mode, whatever style the person chose for text", async () => {
        usePromptImprovementStore.getState().setStyle("planning");
        render(<PromptImprovementPanel styleOverride="image" />);

        fireEvent.click(screen.getByRole("button", { name: "Improve" }));

        await waitFor(() => expect(improver.improvePrompt).toHaveBeenCalledWith("draft a reply", expect.objectContaining({ style: "image" })));
        expect(usePromptImprovementStore.getState().style).toBe("planning");
    });

    it("marks the composer's draft when the rewrite is applied", () => {
        render(<PromptImprovementPanel />);

        fireEvent.click(screen.getByRole("button", { name: "Apply" }));

        expect(useChatUIStore.getState().composerText).toBe("Draft a short, polite reply that declines the meeting.");
        expect(useChatUIStore.getState().composerDraftFrom).toBe("improvedPrompt");
    });
});
