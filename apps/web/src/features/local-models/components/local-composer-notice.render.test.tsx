import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import LocalComposerNotice from "./local-composer-notice";

const state = vi.hoisted(() => {
    return { facts: {} as { vision?: boolean }, target: undefined as { baseUrl: string; modelId: string } | undefined };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-current-model", () => {
    return { default: () => "custom:ollama/m" };
});
vi.mock("../hooks/use-local-model-turn", () => {
    return { useLocalModelTarget: () => state.target };
});
vi.mock("../hooks/use-local-model-facts", () => {
    return { useLocalModelFacts: () => state.facts };
});

const image = { type: "image" };

beforeEach(() => {
    state.facts = {};
    state.target = { baseUrl: "http://localhost:11434/v1", modelId: "smollm2" };
});

describe(LocalComposerNotice, () => {
    it("names the model that cannot read the attached image", () => {
        state.facts = { vision: false };
        render(<LocalComposerNotice attachments={[image]} />);

        expect(screen.getByRole("status").textContent).toContain("smollm2 cannot read images");
    });

    it("says a document does not go to a local model, whatever the model reads", () => {
        state.facts = { vision: true };
        render(<LocalComposerNotice attachments={[image, { type: "document" }]} />);

        expect(screen.getByRole("status").textContent).toContain("text and images only");
    });

    it("stays quiet for a model that reads images, one that does not say, and a hosted model", () => {
        const { rerender } = render(<LocalComposerNotice attachments={[image]} />);

        expect(screen.queryByRole("status")).toBeNull();

        state.facts = { vision: true };
        rerender(<LocalComposerNotice attachments={[{ ...image }]} />);

        expect(screen.queryByRole("status")).toBeNull();

        state.facts = { vision: false };
        state.target = undefined;
        rerender(<LocalComposerNotice attachments={[{ ...image }, { type: "document" }]} />);

        expect(screen.queryByRole("status")).toBeNull();
    });
});
