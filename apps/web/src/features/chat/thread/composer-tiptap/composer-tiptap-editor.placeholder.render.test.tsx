/** The composer's hint fades when it changes, and only then: a composer that just appeared shows it at once. */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: null };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-favorite-models", () => {
    return {
        default: () => {
            return { favoriteModelIds: [] };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

// The popups need a query client and auth; they are not part of the hint.
vi.mock("./slash-command-popup", () => {
    return { default: () => null };
});

vi.mock("./file-mention-popup", () => {
    return { default: () => null };
});

vi.mock("./variable-autocomplete-popup", () => {
    return { default: () => null };
});

vi.mock("./use-mention-prefetch", () => {
    return { default: () => false };
});

const { ComposerTiptapEditor } = await import("./composer-tiptap-editor");

const FADE_MS = 180;

const editorWith = (placeholder: string) => <ComposerTiptapEditor onChange={() => {}} onSubmit={() => {}} placeholder={placeholder} value="" />;

/* eslint-disable testing-library/no-node-access -- the hint is a decoration: a class and an attribute, with no role or text to find it by */
const isFading = (): boolean => document.querySelector(".placeholder-changing") !== null;

const hint = (): string | undefined => document.querySelector<HTMLElement>(".is-editor-empty")?.dataset.placeholder;
/* eslint-enable testing-library/no-node-access */

describe("the composer's hint", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("does not fade when the composer appears", () => {
        render(editorWith("Ask me anything..."));

        expect(hint()).toBe("Ask me anything...");
        expect(isFading()).toBe(false);
    });

    it("fades to the new hint when it changes", () => {
        const { rerender } = render(editorWith("Ask me anything..."));

        rerender(editorWith("Describe an image..."));

        expect(isFading()).toBe(true);

        act(() => {
            vi.advanceTimersByTime(FADE_MS);
        });

        expect(hint()).toBe("Describe an image...");
        expect(isFading()).toBe(false);
    });

    it("is not left faded out when it changes back during the fade", () => {
        const { rerender } = render(editorWith("Ask me anything..."));

        rerender(editorWith("Describe an image..."));
        rerender(editorWith("Ask me anything..."));

        expect(hint()).toBe("Ask me anything...");
        expect(isFading()).toBe(false);
    });
});
