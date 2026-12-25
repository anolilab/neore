// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import HostQuestions from "./host-questions";

const state = vi.hoisted(() => {
    return {
        mutateAsync: vi.fn(),
        isError: false,
        pending: [] as { fail: (reason: unknown) => void; promise: Promise<unknown>; settle: (value: unknown) => void }[],
        questions: [] as undefined | unknown[],
        refetch: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { acp: { questions: { answerHostQuestion: { mutationOptions: () => undefined }, getHostQuestions: { queryOptions: () => undefined } } } };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: () => {
            return { mutateAsync: state.mutateAsync };
        },
        useQuery: () => {
            return { data: state.questions, dataUpdatedAt: Date.now(), isError: state.isError, isFetching: false, refetch: state.refetch };
        },
    };
});

vi.mock("./host-send-errors", () => {
    return {
        default: () => {
            return { busy: "busy", offline: "offline", outdated: "outdated" };
        },
    };
});

/** A mutation call the test settles by hand, so several can be in flight at once. */
const deferred = () => {
    let settle: (value: unknown) => void = () => {};
    let fail: (reason: unknown) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web's TypeScript lib has no `Promise.withResolvers`
    const promise = new Promise<unknown>((resolve, reject) => {
        settle = resolve;
        fail = reject;
    });

    return { fail, promise, settle };
};

const send = (card = 0) => {
    fireEvent.change(screen.getAllByLabelText("Branch")[card] as HTMLElement, { target: { value: "main" } });
    fireEvent.click(screen.getAllByRole("button", { name: "Send answer" })[card] as HTMLElement);
};

const answered = async (result: { reason?: string; sent: boolean }) => {
    const call = state.pending.at(-1);

    await act(async () => {
        call?.settle(result);
        await call?.promise;
    });
};

const isDisabled = (card = 0) => (screen.getAllByRole("button", { name: "Send answer" })[card] as HTMLButtonElement).disabled;

const question = (requestId: string) => {
    // The server's clock is an hour ahead of this one, and the question ends ten minutes after it was read.
    const now = Date.now() + 60 * 60_000;

    return {
        expiresAt: now + 10 * 60_000,
        fields: [{ id: "f0", kind: "text", label: "Branch", required: false }],
        message: `Which ${requestId}?`,
        now,
        requestId,
    };
};

beforeEach(() => {
    vi.useFakeTimers();
    state.isError = false;
    state.pending = [];
    state.refetch.mockReset();
    state.mutateAsync.mockReset();
    state.mutateAsync.mockImplementation(() => {
        const call = deferred();

        state.pending.push(call);

        return call.promise;
    });
});

const mount = (...requestIds: string[]) => {
    state.questions = requestIds.map((requestId) => question(requestId));
    render(<HostQuestions agent="Agent" running threadId="t1" unlockProof={undefined} />);
};

afterEach(() => {
    vi.useRealTimers();
});

describe("HostQuestions", () => {
    it("counts the time left on this device's clock, whatever the server's says", () => {
        mount("q1");

        expect(screen.getByText("Expires in 10:00")).toBeTruthy();
    });

    it("says that the questions could not be loaded, and reads them again on request", () => {
        state.questions = undefined;
        state.isError = true;
        render(<HostQuestions agent="Agent" running threadId="t1" unlockProof={undefined} />);

        expect(screen.getByRole("alert").textContent).toContain("Could not load the agent's questions.");
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(state.refetch).toHaveBeenCalledTimes(1);
    });

    it("shows nothing while a turn has asked nothing", () => {
        state.questions = [];

        render(<HostQuestions agent="Agent" running threadId="t1" unlockProof={undefined} />);

        expect(screen.queryByRole("list")).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("sends the unlock proof with an answer and with a decline", () => {
        state.questions = [question("q1"), question("q2")];
        render(<HostQuestions agent="Agent" running threadId="t1" unlockProof="proof" />);
        send();
        fireEvent.click(screen.getAllByRole("button", { name: "Decline" })[1] as HTMLElement);

        expect(state.mutateAsync.mock.calls.map(([body]) => body as unknown)).toMatchObject([
            { action: "accept", requestId: "q1", unlockProof: "proof" },
            { action: "decline", requestId: "q2", unlockProof: "proof" },
        ]);
    });

    it("opens the card again, with what was typed, when the computer never takes the answer", async () => {
        mount("q1");
        send();
        await answered({ sent: true });
        expect(isDisabled()).toBe(true);

        act(() => vi.advanceTimersByTime(75_000));

        expect(isDisabled()).toBe(false);
        expect((screen.getByLabelText("Branch") as HTMLTextAreaElement).value).toBe("main");
        expect(screen.getByRole("alert").textContent).toBe("Your computer did not take the answer. Send it again.");
    });

    it.each([
        ["secret", "That looks like a password or a key. Set it on your computer instead of typing it here."],
        ["too_long", "These answers are too long to send together. Shorten them."],
        ["not_waiting", "This question was already answered."],
        ["offline", "offline"],
    ])("words a refusal for %s and leaves the form open", async (reason, text) => {
        mount("q1");
        send();
        await answered({ reason, sent: false });

        expect(screen.getByRole("alert").textContent).toBe(text);
        expect(isDisabled()).toBe(false);
    });

    it("opens the card again with a notice when the send fails", async () => {
        mount("q1");
        send();
        await act(async () => {
            state.pending.at(-1)?.fail(new Error("network"));
            await state.pending.at(-1)?.promise.catch(() => undefined);
        });

        expect(screen.getByRole("alert").textContent).toBe("Could not send your answer.");
        expect(isDisabled()).toBe(false);
    });

    it("settles each card by its own answer when two sends are in flight at once", async () => {
        mount("q1", "q2");

        send(0);
        send(1);

        expect(state.pending).toHaveLength(2);
        expect(isDisabled(0)).toBe(true);
        expect(isDisabled(1)).toBe(true);

        // The first answer is taken; the second is still on its way and its card stays locked.
        await act(async () => {
            state.pending[0]?.settle({ sent: true });
            await state.pending[0]?.promise;
        });
        expect(screen.getAllByText("Answer sent — continuing")).toHaveLength(1);
        expect(screen.getAllByText("Sending your answer…")).toHaveLength(1);

        // The second is refused: only that card opens again, the first stays sent.
        await act(async () => {
            state.pending[1]?.settle({ reason: "busy", sent: false });
            await state.pending[1]?.promise;
        });
        expect(isDisabled(0)).toBe(true);
        expect(isDisabled(1)).toBe(false);
        expect(screen.getAllByText("Answer sent — continuing")).toHaveLength(1);
    });
});
