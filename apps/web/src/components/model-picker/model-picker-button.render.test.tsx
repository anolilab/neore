// @vitest-environment jsdom

import type { GatewayModel } from "@neore/ai/models";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import ModelPickerButton from "./model-picker-button";

const text = { id: "txt/a", mode: "text", name: "Text A", provider: "x" } as GatewayModel;
const image = { id: "img/a", mode: "image", name: "Image A", provider: "x" } as GatewayModel;
const hostedCustom = { id: "custom:p:m", mode: "text", name: "Hosted custom", provider: "custom" } as GatewayModel;

vi.mock("@lingui/core/macro", () => {
    return { plural: () => "" };
});
vi.mock("@lingui/react/macro", () => {
    return {
        Plural: () => null,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/ai/models", () => {
    return {
        enabledModelOf: (id: string) => (id.startsWith("txt/") ? { id } : undefined),
        resolveRetiredModelId: (id: string) => (id === "txt/retired" ? "txt/a" : id),
    };
});
vi.mock("@neore/ui/components/ai-elements/provider-icon", () => {
    return { ProviderIcon: () => null };
});
// The popover is not the subject: its content is always there.
vi.mock("@neore/ui/components/popover", () => {
    return {
        Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        PopoverTrigger: ({ render: trigger }: { render: ReactNode }) => trigger,
    };
});
vi.mock("rooks", () => {
    return { useMediaMatch: () => false };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: false };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-favorite-models", () => {
    return {
        default: () => {
            return { favoriteModelIds: [], swapFavorites: vi.fn(), toggleFavorite: vi.fn() };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-model-nicknames", () => {
    return {
        default: () => {
            return { nicknames: {} };
        },
    };
});
vi.mock("@/features/settings/hooks/use-custom-models", () => {
    return { default: (enabled: boolean) => (enabled ? [hostedCustom] : []) };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [text, image] };
});
// Only what the button hands the picker is looked at.
vi.mock("./model-picker", () => {
    return {
        default: ({ hideModeFilter, initialModelId, models }: { hideModeFilter?: boolean; initialModelId?: string; models: GatewayModel[] }) => (
            <div data-initial={initialModelId} data-testid="picker">
                {models.map((entry) => entry.id).join(",")}|{String(hideModeFilter === true)}
            </div>
        ),
    };
});

describe("ModelPickerButton for a caller that takes a text model", () => {
    it("lists enabled text models only and hides the type filter", () => {
        render(<ModelPickerButton modelId="txt/a" textOnly />);

        expect(screen.getByTestId("picker").textContent).toBe("txt/a|true");
    });

    it("lists every model, with the type filter, for any other caller", () => {
        render(<ModelPickerButton modelId="txt/a" />);

        expect(screen.getByTestId("picker").textContent).toBe("txt/a,img/a|false");
    });

    it("names a hosted custom chat's own model, which it does not offer", () => {
        render(<ModelPickerButton modelId="custom:p:m" textOnly />);

        expect(screen.getByRole("button", { name: "Model: Hosted custom" })).toBeTruthy();
        expect(screen.getByTestId("picker").textContent).toBe("txt/a|true");
    });

    it("opens the picker on the model that now runs a saved retired id, as the trigger names it", () => {
        render(<ModelPickerButton modelId="txt/retired" textOnly />);

        expect(screen.getByRole("button", { name: "Model: Text A" })).toBeTruthy();
        expect(screen.getByTestId("picker").dataset.initial).toBe("txt/a");
    });

    it("keeps an id the list does not have as it is", () => {
        render(<ModelPickerButton modelId="txt/gone" textOnly />);

        expect(screen.getByTestId("picker").dataset.initial).toBe("txt/gone");
    });
});
