/**
 * Locking a chat while a title, a suggestion or a remember request is being sent for it (`backend/lunora/agent/model-requests.ts`): the
 * lock is refused with a code, and the dialog asks again by itself instead of showing an error.
 */

import { MODEL_REQUEST_BUSY_CODE } from "@neore/backend/chat/model-request-codes";
import { forgetAllUnlockProofs } from "@neore/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThreadLockDialog } from "./thread-lock-dialog";

const harness = vi.hoisted(() => {
    const client = {
        action: vi.fn(),
        canQueueOffline: () => false,
        getAuthToken: () => null,
        mutation: vi.fn(),
        onAuthTokenChange: () => () => {},
        query: vi.fn(),
        setWsTicket: () => {},
        subscribe: vi.fn(),
    };

    return { client };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@lunora/react", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@lunora/react")>();

    return { ...actual, useLunora: () => harness.client };
});

const busy = () => Object.assign(new Error("A title is being generated for this chat. Try again in a moment."), { data: { code: MODEL_REQUEST_BUSY_CODE } });

const typing = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

const submitPasscode = async (onOpenChange: (open: boolean) => void) => {
    const user = typing();
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

    render(
        <QueryClientProvider client={queryClient}>
            <ThreadLockDialog mode="set" onOpenChange={onOpenChange} open threadId="thread-1" />
        </QueryClientProvider>,
    );

    await user.type(screen.getByLabelText("New passcode"), "correct horse battery");
    await user.type(screen.getByLabelText("Type it again"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Lock this chat" }));
};

beforeEach(() => {
    harness.client.mutation.mockReset();
    vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
    vi.useRealTimers();
    forgetAllUnlockProofs();
});

describe("the lock dialog", () => {
    it("asks again by itself while a model request is being sent, and closes once the lock lands", async () => {
        const onOpenChange = vi.fn();

        harness.client.mutation
            .mockRejectedValueOnce(busy())
            .mockRejectedValueOnce(busy())
            .mockResolvedValueOnce({ expiresAt: Date.now() + 60_000, ok: true, proof: "proof-1" });

        await submitPasscode(onOpenChange);
        await vi.advanceTimersByTimeAsync(1000);
        await vi.advanceTimersByTimeAsync(1500);

        await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        expect(harness.client.mutation).toHaveBeenCalledTimes(3);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says the chat is still being worked on, not that something went wrong, once the waits are spent", async () => {
        harness.client.mutation.mockRejectedValue(busy());

        await submitPasscode(vi.fn());
        await vi.advanceTimersByTimeAsync(20_000);

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("This chat is still being worked on. Try again in a moment.");
        expect(harness.client.mutation).toHaveBeenCalledTimes(8);
    });

    it("asks no more once the person has closed the dialog, so no lock lands after they gave up", async () => {
        const onOpenChange = vi.fn();

        harness.client.mutation.mockRejectedValue(busy());

        await submitPasscode(onOpenChange);
        await vi.advanceTimersByTimeAsync(1000);
        await typing().click(screen.getByRole("button", { name: "Cancel" }));
        await vi.advanceTimersByTimeAsync(30_000);

        expect(onOpenChange).toHaveBeenCalledWith(false);
        expect(harness.client.mutation).toHaveBeenCalledTimes(2);
    });

    it("keeps the button disabled between two tries", async () => {
        harness.client.mutation.mockRejectedValue(busy());

        await submitPasscode(vi.fn());
        await vi.advanceTimersByTimeAsync(500);

        expect((screen.getByRole("button", { name: "Checking…" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("does not ask again for another refusal", async () => {
        harness.client.mutation.mockRejectedValue(Object.assign(new Error("already locked"), { data: { code: "CONFLICT" } }));

        await submitPasscode(vi.fn());

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Something went wrong. Nothing was changed. Try again.");
        expect(harness.client.mutation).toHaveBeenCalledTimes(1);
    });
});
