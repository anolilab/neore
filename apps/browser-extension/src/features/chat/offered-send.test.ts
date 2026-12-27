import { describe, expect, it, vi } from "vitest";

import type { PageContext } from "@/page-context/build";
import { PageContextError } from "@/page-context/build";

import { sendOfferedPage } from "./offered-send";

const CONTEXT = { text: "Page text", title: "Retry", url: "https://example.com/retry" } as PageContext;

describe(sendOfferedPage, () => {
    it("sends the page that was read, while everything is as it was", async () => {
        const send = vi.fn(async () => true);

        await expect(sendOfferedPage({ capture: async () => CONTEXT, isCurrent: () => true, send })).resolves.toStrictEqual({ sent: true, status: "done" });
        expect(send).toHaveBeenCalledExactlyOnceWith(CONTEXT);
    });

    it("sends nothing when the person left, removed the page or another account signed in while it was read", async () => {
        const send = vi.fn(async () => true);
        let current = true;
        const capture = async () => {
            // Any of the three: the chat unmounted, the card was removed, the account changed.
            current = false;

            return CONTEXT;
        };

        await expect(sendOfferedPage({ capture, isCurrent: () => current, send })).resolves.toStrictEqual({ status: "cancelled" });
        expect(send).not.toHaveBeenCalled();
    });

    it("says nothing of a read that failed after the person left", async () => {
        const send = vi.fn(async () => true);
        const capture = async (): Promise<PageContext> => {
            throw new PageContextError("The page did not return any content.");
        };

        await expect(sendOfferedPage({ capture, isCurrent: () => false, send })).resolves.toStrictEqual({ status: "cancelled" });
        expect(send).not.toHaveBeenCalled();
    });

    it("reports a failed read, sending nothing", async () => {
        const send = vi.fn(async () => true);
        const capture = async (): Promise<PageContext> => {
            throw new PageContextError("The page did not return any content.");
        };

        await expect(sendOfferedPage({ capture, isCurrent: () => true, send })).resolves.toStrictEqual({
            message: "The page did not return any content.",
            status: "unreadable",
        });
        expect(send).not.toHaveBeenCalled();
    });

    it("gives a plain sentence for an unexpected failure", async () => {
        const capture = async (): Promise<PageContext> => {
            throw new Error("boom");
        };

        await expect(sendOfferedPage({ capture, isCurrent: () => true, send: vi.fn() })).resolves.toStrictEqual({
            message: "Could not read this page.",
            status: "unreadable",
        });
    });

    it("hands back a send that failed, so the text can be restored", async () => {
        await expect(sendOfferedPage({ capture: async () => CONTEXT, isCurrent: () => true, send: async () => false })).resolves.toStrictEqual({
            sent: false,
            status: "done",
        });
    });
});
