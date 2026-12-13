import type { GatewayModel } from "@neore/ai/models";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ModelPicker from "./model-picker";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

vi.mock("@/hooks/use-model-filter-rules", () => {
    return {
        useBlockedCreators: () => {
            return { blockedCreators: [], isLoaded: true, setBlockedCreators: vi.fn() };
        },
        withCreatorHidden: (blocked: string[]) => blocked,
        withoutCreator: (blocked: string[]) => blocked,
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useSession: () => {
                        return { data: null };
                    },
                },
            };
        },
    };
});

const inviteOnly = vi.hoisted(() => {
    return { canSignUp: true, signUpHref: "/auth/sign-up" };
});

vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { canSignUp: inviteOnly.canSignUp, inviteOnly: !inviteOnly.canSignUp, mustSignIn: false, signUpHref: inviteOnly.signUpHref };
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

vi.mock("@/lib/analytics", () => {
    return { trackEvent: vi.fn() };
});

vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children: ReactNode }) => children };
});

// Base UI's scroll area constructs a ResizeObserver; the shared setup's stub (redefined before each test) is not a
// constructor, so this one is set after it.
beforeEach(() => {
    inviteOnly.canSignUp = true;
    inviteOnly.signUpHref = "/auth/sign-up";
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

const kimi = { displayProvider: "Moonshot", id: "cf-kimi-k2.5", mode: "text", name: "Kimi K2.5 (Workers AI)", provider: "cloudflare" } as GatewayModel;
const gpt = { displayProvider: "OpenAI", id: "openai/gpt-5", mode: "text", name: "GPT-5", provider: "openrouter" } as GatewayModel;

const picker = (models: GatewayModel[]) => <ModelPicker defaultModeFilter="text" defaultTab="all" footer={null} initialModelId={kimi.id} models={models} />;

describe("ModelPicker opening scope", () => {
    it("scopes to the selected model's creator when the catalog arrives after the picker opened", () => {
        const view = render(picker([]));

        view.rerender(picker([kimi, gpt]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
        expect(screen.queryByText("GPT-5")).toBeNull();
    });

    it("scopes to the creator straight away when the catalog is already there", () => {
        render(picker([kimi, gpt]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
        expect(screen.queryByText("GPT-5")).toBeNull();
    });

    it("waits for the selected model, not just any model, before scoping", () => {
        const view = render(picker([gpt]));

        expect(screen.getByText("GPT-5")).toBeTruthy();

        view.rerender(picker([gpt, kimi]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
        expect(screen.queryByText("GPT-5")).toBeNull();
    });

    it("drops the scope when the selected model's creator leaves the list", () => {
        const view = render(picker([kimi, gpt]));

        view.rerender(picker([gpt]));

        expect(screen.getByText("GPT-5")).toBeTruthy();
    });

    it("keeps the opening scope when leaving Starred for All models", () => {
        // A star on the other creator's model, so the picker opens on Starred and the click below is the Starred-to-All move.
        render(<ModelPicker defaultModeFilter="text" favorites={[gpt.id]} footer={null} initialModelId={kimi.id} models={[kimi, gpt]} />);

        expect(screen.getByText("GPT-5")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "All models" }));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
        expect(screen.queryByText("GPT-5")).toBeNull();
    });
});

describe("ModelPicker starting tab", () => {
    const starting = (favorites: string[], models: GatewayModel[] = [kimi, gpt]) => (
        <ModelPicker defaultModeFilter="text" favorites={favorites} footer={null} models={models} />
    );

    it("opens on All models when nothing is starred, so a new person sees models and a search finds them", () => {
        render(starting([]));

        expect(screen.queryByText("No starred models")).toBeNull();
        expect(screen.getByText("GPT-5")).toBeTruthy();
        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
    });

    it("moves to Starred when the favorites arrive after the picker opened, until the person has chosen a tab", () => {
        const view = render(starting([]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();

        view.rerender(starting([gpt.id]));

        expect(screen.getByText("GPT-5")).toBeTruthy();
        expect(screen.queryByText("Kimi K2.5 (Workers AI)")).toBeNull();
    });

    it("keeps a search of All models when a favorite arrives after the person started typing", () => {
        const view = render(starting([]));

        fireEvent.change(screen.getByPlaceholderText("Search models..."), { target: { value: "Kimi" } });
        view.rerender(starting([gpt.id]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
        expect(screen.queryByText("GPT-5")).toBeNull();
    });

    it("returns to All models when the starred models stop being listable before the person has acted", () => {
        const view = render(starting([gpt.id]));

        expect(screen.queryByText("Kimi K2.5 (Workers AI)")).toBeNull();

        view.rerender(starting([gpt.id], [kimi]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
    });

    it("stays on All when the person picked All before the favorites arrived", () => {
        const view = render(starting([]));

        fireEvent.click(screen.getByRole("button", { name: "All models" }));
        view.rerender(starting([gpt.id]));

        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
    });

    it("opens on All models when every saved star is gone from the catalog, so the list is not empty", () => {
        render(starting(["a/model-removed-from-the-catalog"]));

        expect(screen.getByText("GPT-5")).toBeTruthy();
        expect(screen.getByText("Kimi K2.5 (Workers AI)")).toBeTruthy();
    });

    it("opens on Starred when something is starred, and lists only the starred models", () => {
        render(starting([gpt.id]));

        expect(screen.getByText("GPT-5")).toBeTruthy();
        expect(screen.queryByText("Kimi K2.5 (Workers AI)")).toBeNull();
    });
});

describe("ModelPicker guest banner", () => {
    const guestPicker = () => <ModelPicker defaultModeFilter="text" defaultTab="all" footer={null} initialModelId={kimi.id} isAnonymous models={[kimi, gpt]} />;

    it("offers sign-up when registration is open", () => {
        render(guestPicker());

        expect(screen.getByRole("link", { name: "Subscribe for $8/mo to unlock all models." }).getAttribute("href")).toBe("/auth/sign-up");
    });

    it("keeps the visitor's invitation on the sign-up link", () => {
        inviteOnly.signUpHref = "/auth/sign-up?invite=tok";

        render(guestPicker());

        expect(screen.getByRole("link", { name: "Subscribe for $8/mo to unlock all models." }).getAttribute("href")).toBe("/auth/sign-up?invite=tok");
    });

    it("offers sign-in, not sign-up, under invite-only without an invitation", () => {
        inviteOnly.canSignUp = false;

        render(guestPicker());

        expect(screen.getByRole("link", { name: "Sign in to unlock all models." }).getAttribute("href")).toBe("/auth/sign-in");
        expect(screen.queryByRole("link", { name: "Subscribe for $8/mo to unlock all models." })).toBeNull();
    });
});

describe("ModelPicker selection modes", () => {
    it("offers the Parallel tab, and hides it for a caller that takes one model only", () => {
        const view = render(<ModelPicker defaultModeFilter="text" defaultTab="all" footer={null} models={[kimi, gpt]} />);

        expect(screen.getByRole("button", { name: "Parallel" })).toBeTruthy();

        view.rerender(<ModelPicker defaultModeFilter="text" defaultTab="all" footer={null} models={[kimi, gpt]} singleOnly />);

        expect(screen.queryByRole("button", { name: "Parallel" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Single" })).toBeNull();
    });
});
