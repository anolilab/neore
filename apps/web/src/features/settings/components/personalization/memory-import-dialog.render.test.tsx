/**
 * `<MemoryImportDialog>`: with memory off it only offers to turn memory on; with it on, a
 * preview lists the facts and the save sends only the ones left checked, with the chosen app.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import MemoryImportDialog from "./memory-import-dialog";

const calls = vi.hoisted(() => {
    return { preview: vi.fn(), save: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { number: (value: number) => value.toLocaleString("en-US") },
                t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                    "message" in strings ? strings.message : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraActionOptions: (ref: unknown) => {
            return { mutationFn: JSON.stringify(ref).includes("preview") ? calls.preview : calls.save };
        },
    };
});

const LIKES_TEA_RE = /likes tea/;
const TOO_LONG_RE = /longer than 20,000 characters/;

const openDialog = (memoryEnabled: boolean, onEnableMemory: () => Promise<void> = async () => undefined) => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <MemoryImportDialog memoryEnabled={memoryEnabled} onEnableMemory={onEnableMemory} onImported={vi.fn()} />
        </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Bring in what another AI knows about you" }));
};

// The dialog's scroll area constructs a ResizeObserver; its close waits on `getAnimations`.
class ResizeObserverStub {
    disconnect() {
        return this;
    }

    observe() {
        return this;
    }

    unobserve() {
        return this;
    }
}

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
});

afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(Element.prototype, "getAnimations");
    calls.preview.mockReset();
    calls.save.mockReset();
});

describe("memory import dialog", () => {
    it("offers to turn memory on and nothing else while it is off", async () => {
        const user = userEvent.setup();

        expect.assertions(3);

        const onEnableMemory = vi.fn(async () => undefined);

        openDialog(false, onEnableMemory);

        await user.click(await screen.findByRole("button", { name: "Turn on memory" }));

        expect(onEnableMemory).toHaveBeenCalledOnce();
        expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
        expect(screen.queryByLabelText("3. Paste its answer")).toBeNull();
    });

    it("saves only the facts left checked, with the chosen app", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        calls.preview.mockResolvedValue({
            cut: 0,
            dropped: 1,
            facts: [
                { memory: "The user is a nurse", type: "identity" },
                { memory: "The user likes tea", type: "preference" },
            ],
        });
        calls.save.mockResolvedValue({ added: 1, alreadyKnown: 0, updated: 0 });

        openDialog(true);

        await user.click(await screen.findByRole("button", { name: "Gemini" }));
        await user.clear(screen.getByLabelText("3. Paste its answer"));
        await user.type(screen.getByLabelText("3. Paste its answer"), "The user is a nurse\nThe user likes tea");
        await user.click(screen.getByRole("button", { name: "Preview" }));

        const likesTea = await screen.findByRole("checkbox", { name: LIKES_TEA_RE });

        // The Preview button unmounted: focus lands on the step it opened, not the page.
        expect(document.activeElement?.textContent).toBe("4. Choose what to keep");

        await user.click(likesTea);

        await user.click(screen.getByRole("button", { name: "Save 1 memory" }));

        await waitFor(() => expect(calls.save).toHaveBeenCalledOnce());

        expect(calls.save.mock.calls[0]?.[0]).toStrictEqual({ app: "gemini", facts: [{ memory: "The user is a nurse", type: "identity" }] });
    });

    it("says a paste is too long instead of cutting it, and offers no preview of it", async () => {
        expect.assertions(2);

        openDialog(true);

        fireEvent.change(await screen.findByLabelText("3. Paste its answer"), { target: { value: "x".repeat(20_001) } });

        expect(screen.getByText(TOO_LONG_RE)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Preview" }).hasAttribute("disabled")).toBe(true);
    });

    it("reopens on the paste step, not on a preview it was closed with", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        calls.preview.mockResolvedValue({ cut: 0, dropped: 0, facts: [{ memory: "The user is a nurse", type: "identity" }] });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await screen.findByRole("checkbox");
        act(() => {
            screen.getByRole("dialog").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await user.click(screen.getByRole("button", { name: "Bring in what another AI knows about you" }));

        expect(await screen.findByLabelText("3. Paste its answer")).toBeTruthy();
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("does not show a preview that answers after the dialog closed", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        let closed = false;

        // Answers only once the dialog is closed.
        calls.preview.mockImplementation(async () => {
            await vi.waitUntil(() => closed);

            return { cut: 0, dropped: 0, facts: [{ memory: "The user is a nurse", type: "identity" }] };
        });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await waitFor(() => expect(calls.preview).toHaveBeenCalledOnce());
        act(() => {
            screen.getByRole("dialog").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        closed = true;
        await calls.preview.mock.results[0]?.value;
        await user.click(screen.getByRole("button", { name: "Bring in what another AI knows about you" }));

        expect(await screen.findByLabelText("3. Paste its answer")).toBeTruthy();
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("stays open while a save runs, so its answer cannot drop a later paste", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        let released = false;

        calls.preview.mockResolvedValue({ cut: 0, dropped: 0, facts: [{ memory: "The user is a nurse", type: "identity" }] });
        // Answers only once released.
        calls.save.mockImplementation(async () => {
            await vi.waitUntil(() => released);

            return { added: 1, alreadyKnown: 0, updated: 0 };
        });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await user.click(await screen.findByRole("button", { name: "Save 1 memory" }));
        await waitFor(() => expect(calls.save).toHaveBeenCalledOnce());
        act(() => {
            screen.getByRole("dialog").focus();
        });
        await user.keyboard("{Escape}");

        await expect(waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 300 })).rejects.toThrow("to be null");

        released = true;

        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("shows no error for a preview that fails after the dialog closed", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        let closed = false;

        vi.mocked(toast.error).mockClear();
        calls.preview.mockImplementation(async () => {
            await vi.waitUntil(() => closed);

            throw new Error("model down");
        });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await waitFor(() => expect(calls.preview).toHaveBeenCalledOnce());
        act(() => {
            screen.getByRole("dialog").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        closed = true;
        await calls.preview.mock.results[0]?.value.catch(() => undefined);
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(toast.error).not.toHaveBeenCalled();
    });

    it("reopens editable while a preview from the closed dialog is still pending", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        let released = false;

        // Still pending when the dialog reopens.
        calls.preview.mockImplementation(async () => {
            await vi.waitUntil(() => released);

            return { cut: 0, dropped: 0, facts: [] };
        });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await waitFor(() => expect(screen.getByLabelText("3. Paste its answer").hasAttribute("readonly")).toBe(true));
        act(() => {
            screen.getByRole("dialog").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await user.click(screen.getByRole("button", { name: "Bring in what another AI knows about you" }));

        const field = await screen.findByLabelText("3. Paste its answer");

        expect(field.hasAttribute("readonly")).toBe(false);
        expect(screen.getByRole("button", { name: "Preview" }).hasAttribute("disabled")).toBe(false);

        released = true;
    });

    it("returns focus to the paste field on Back", async () => {
        const user = userEvent.setup();

        expect.assertions(1);

        calls.preview.mockResolvedValue({ cut: 0, dropped: 0, facts: [{ memory: "The user is a nurse", type: "identity" }] });

        openDialog(true);

        await user.clear(await screen.findByLabelText("3. Paste its answer"));
        await user.type(await screen.findByLabelText("3. Paste its answer"), "The user is a nurse");
        await user.click(screen.getByRole("button", { name: "Preview" }));
        await user.click(await screen.findByRole("button", { name: "Back" }));

        await waitFor(() => expect(document.activeElement?.tagName).toBe("TEXTAREA"));
    });
});
