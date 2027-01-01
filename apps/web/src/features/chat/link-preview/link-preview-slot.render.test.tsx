import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { UIMessage } from "@/lib/agent";

import LinkPreviewSlot from "./link-preview-slot";

vi.mock("./link-previews", () => {
    return { default: ({ urls }: { urls: string[] }) => <p>{urls.join(" ")}</p> };
});

const text = "see https://example.com/page";

const userMessage = (part: { providerMetadata?: { neore: { commandOutput: boolean } } }): UIMessage =>
    ({ id: "m1", parts: [{ text, type: "text", ...part }], role: "user", status: "success", text }) as unknown as UIMessage;

describe("LinkPreviewSlot", () => {
    it("previews a link the person sent", async () => {
        render(<LinkPreviewSlot message={userMessage({})} />);

        await expect(screen.findByText("https://example.com/page")).resolves.toBeTruthy();
    });

    it("fetches nothing for a link a command printed", () => {
        const { container } = render(<LinkPreviewSlot message={userMessage({ providerMetadata: { neore: { commandOutput: true } } })} />);

        expect(container.getHTML()).toBe("");
    });
});
