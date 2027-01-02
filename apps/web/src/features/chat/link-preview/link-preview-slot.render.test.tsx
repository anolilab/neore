import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { UIMessage } from "@/lib/agent";

import LinkPreviewSlot from "./link-preview-slot";

vi.mock("./link-previews", () => {
    return { default: ({ urls }: { urls: string[] }) => <p>{urls.join(" ")}</p> };
});

const userMessage = (text: string, part: { providerMetadata?: { neore: { commandOutput: boolean } } } = {}): UIMessage =>
    ({ id: text, parts: [{ text, type: "text", ...part }], role: "user", status: "success", text }) as unknown as UIMessage;

describe("LinkPreviewSlot", () => {
    it("previews a link the person sent and fetches nothing for one a command printed", async () => {
        render(
            <>
                <LinkPreviewSlot message={userMessage("https://printed.example.com/a", { providerMetadata: { neore: { commandOutput: true } } })} />
                <LinkPreviewSlot message={userMessage("https://sent.example.com/b")} />
            </>,
        );

        // Both would load the same cards, so the sent one showing means the printed one had its chance.
        await expect(screen.findByText("https://sent.example.com/b")).resolves.toBeTruthy();
        expect(screen.queryByText("https://printed.example.com/a")).toBeNull();
    });
});
