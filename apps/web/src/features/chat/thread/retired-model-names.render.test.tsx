// @vitest-environment jsdom

/** An old reply and an old divider name the model as it was, not by its raw id and not as the model that runs its chats now. */
import type { AgentSwitchPart } from "@neore/backend/agent/agent-switch-validators";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import AgentSwitchDivider from "./agent-switch-divider";
import MessageModelBadge from "./message-model-badge";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/ui/components/ai-elements/provider-icon", () => {
    return { ProviderIcon: ({ providerIcon }: { providerIcon: string }) => <i>{`icon ${providerIcon}`}</i> };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/features/chat/move/move-note", () => {
    return { default: () => null };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [{ displayProvider: "OpenAI", id: "openai/gpt-5.1", name: "GPT-5.1", provider: "openrouter" }] };
});

describe(MessageModelBadge, () => {
    it.each([
        ["x-ai/grok-code-fast-1", "Grok Code", "icon xAI"],
        ["openai/gpt-5.1", "GPT-5.1", "icon OpenAI"],
    ])("shows %s as %s with %s", (model, name, icon) => {
        render(<MessageModelBadge model={model} />);

        expect(screen.getByText(name)).toBeTruthy();
        expect(screen.getByText(icon)).toBeTruthy();
    });
});

describe(AgentSwitchDivider, () => {
    it("names both sides of an old switch as they were called", () => {
        const part = {
            from: { kind: "model", model: "openai/o3" },
            mode: "full",
            startMessageId: "m1",
            to: { kind: "model", model: "x-ai/grok-code-fast-1" },
        } as AgentSwitchPart;

        render(<AgentSwitchDivider part={part} />);

        expect(screen.getByRole("separator").getAttribute("aria-label")).toBe("Switched from o3 to Grok Code");
    });
});
