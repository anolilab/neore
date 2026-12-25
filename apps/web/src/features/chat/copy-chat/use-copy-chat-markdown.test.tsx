// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return { query: vi.fn(), showError: vi.fn(), showSuccess: vi.fn(), writeText: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray): string => String.raw({ raw: strings });

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunora: () => {
            return { query: harness.query };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: harness.showError, showSuccess: harness.showSuccess };
});

const { default: useCopyChatMarkdown } = await import("./use-copy-chat-markdown");

describe("useCopyChatMarkdown", () => {
    beforeEach(() => {
        harness.writeText.mockReset().mockResolvedValue(undefined);
        harness.query.mockReset();
        harness.showError.mockReset();
        harness.showSuccess.mockReset();
        vi.stubGlobal("navigator", { clipboard: { writeText: harness.writeText }, userAgent: "" });
        vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("copies the whole chat as Markdown and says so", async () => {
        harness.query.mockResolvedValue({
            isDone: true,
            messages: [{ _creationTime: 2, message: { content: "Ship it on Friday", role: "user" }, text: "Ship it on Friday" }],
            thread: { _creationTime: 1, title: "Launch plan" },
        });
        const { result } = renderHook(() => useCopyChatMarkdown());

        await act(async () => result.current.copyMarkdown("t1"));

        const copied = harness.writeText.mock.calls[0]?.[0] as string;

        expect(copied).toContain("# Launch plan");
        expect(copied).toContain("### User\n\nShip it on Friday");
        expect(harness.showSuccess).toHaveBeenCalledWith("Chat copied to clipboard as Markdown");
        expect(result.current.isCopying).toBe(false);
    });

    it("copies nothing and says it failed when the server refuses, as it does for a locked chat", async () => {
        harness.query.mockRejectedValue(new Error("THREAD_LOCKED"));
        const { result } = renderHook(() => useCopyChatMarkdown());

        await act(async () => result.current.copyMarkdown("t1"));

        expect(harness.writeText).not.toHaveBeenCalled();
        expect(harness.showSuccess).not.toHaveBeenCalled();
        expect(harness.showError).toHaveBeenCalledWith("Failed to copy chat");
        expect(result.current.isCopying).toBe(false);
    });
});
