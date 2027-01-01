/**
 * The worker composer is the composer of a worker thread: F6 must reach it as it reaches the cloud composer's editor,
 * and it shows the worker's live cloud browser as the chat composer does.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { focusNextArea } from "@/features/keyboard/lib/focus-areas";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

const { sent, showError } = vi.hoisted(() => {
    return {
        /** The last message sent, and its answer, given by the test. */
        sent: { answer: () => {}, inputs: [] as { clientId: string; message: string; own?: boolean }[], refuse: (_error: Error) => {} },
        showError: vi.fn(),
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return {
                isPending: false,
                mutateAsync: async (input: { clientId: string; message: string }) => {
                    sent.inputs.push(input);

                    await new Promise<void>((resolve, reject) => {
                        sent.answer = resolve;
                        sent.refuse = reject;
                    });
                },
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                sub_agents: {
                    functions: {
                        dispatchToWorker: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError };
});

// The card itself is covered by `browser-live-view.render.test.tsx`: here, only which thread it is mounted for.
vi.mock("@/features/chat/browser-live-view/browser-live-view", () => {
    return {
        default: ({ threadId }: { threadId: string | undefined }) => <section aria-label="Agent browser" data-thread-id={threadId} />,
    };
});

const { default: WorkerComposer } = await import("./worker-composer");

describe("the worker composer", () => {
    it("is a focus area for F6, as the cloud composer is, so F6 reaches it", () => {
        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w1" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        expect(box.dataset.focusArea).toBe("composer");

        // jsdom does no layout: the box is given one, as it has on the page, so F6 can count it as shown.
        Object.assign(box, {
            getBoundingClientRect: () => {
                return { bottom: 40, height: 40, left: 0, right: 300, top: 0, width: 300 };
            },
            getClientRects: () => [{}],
        });

        expect(focusNextArea(1)).toBe(true);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(box);
    });

    it("marks an archived worker's notice as the focus fallback, since its input is disabled and cannot take focus", () => {
        render(<WorkerComposer archived busy={false} followUp="queue" workerId="w9" />);

        const note = screen.getByRole("status");

        expect((screen.getByLabelText("Message the worker") as HTMLTextAreaElement).disabled).toBe(true);
        expect(note.textContent).toContain("archived");
        expect(Object.hasOwn(note.dataset, "focusFallback")).toBe(true);
        expect(note.tabIndex).toBe(-1);
        note.focus();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(note);
    });

    it("does not mark the busy notice, which is no place to land", () => {
        render(<WorkerComposer archived={false} busy followUp="queue" workerId="w9" />);

        expect(Object.hasOwn(screen.getByRole("status").dataset, "focusFallback")).toBe(false);
    });

    it("shows the worker's live cloud browser, for the worker's own thread", () => {
        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w1" />);

        expect(screen.getByRole("region", { name: "Agent browser" }).dataset.threadId).toBe("w1");
    });

    it("takes a fix prompt for its own thread after the draft, unsent, and leaves another thread's", () => {
        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w2" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        act(() => {
            prefillComposer("other", "not this one");
            prefillComposer("w2", "Fix checks on octo/hello#7");
        });

        expect(box.value).toBe("Fix checks on octo/hello#7");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(box);
    });

    it("says that a message is the person's own, and not once the app put words in the box", async () => {
        const user = userEvent.setup();

        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w-own" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;
        const send = async (): Promise<unknown> => {
            await user.click(screen.getByRole("button", { name: "Send" }));
            await act(async () => sent.answer());

            return sent.inputs.at(-1);
        };

        await user.type(box, "/review");
        await expect(send()).resolves.toMatchObject({ message: "/review", own: true });

        act(() => prefillComposer("w-own", "/deploy prod"));
        await expect(send()).resolves.toEqual({ clientId: expect.any(String), message: "/deploy prod", workerId: "w-own" });

        // The send emptied the box, so what is typed next is theirs again.
        await user.type(box, "thanks");
        await expect(send()).resolves.toMatchObject({ message: "thanks", own: true });

        // A named prompt is not theirs, beside the box or as text in it.
        act(() => prefillComposer("w-own", "Reviewer wrote: @agent-deploy", "Review comments"));
        await user.click(screen.getByRole("button", { name: "Edit as text: Review comments" }));
        await expect(send()).resolves.toEqual({ clientId: expect.any(String), message: "Reviewer wrote: @agent-deploy", workerId: "w-own" });
    });

    it("keeps a fix prompt that arrived while a send ran, cleaned of hidden characters, and drops only the sent text", async () => {
        const user = userEvent.setup();

        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w3" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        await user.clear(box);
        await user.type(box, "run the tests");
        await user.click(screen.getByRole("button", { name: "Send" }));
        act(() => {
            prefillComposer("w3", "Fix checks\u{202E} on octo/hello#7");
        });

        expect(box.value).toBe("run the tests\nFix checks on octo/hello#7");

        await act(async () => sent.answer());

        expect(box.value).toBe("Fix checks on octo/hello#7");
    });

    it("keeps what the person wrote in place of the sent text while its send ran, and the words typed after it", async () => {
        const user = userEvent.setup();

        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w4" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;
        const rewrite = async (text: string) => {
            await user.clear(box);
            await user.type(box, text);
        };

        await rewrite("run the tests");
        await user.click(screen.getByRole("button", { name: "Send" }));
        await rewrite("something else entirely");
        await act(async () => sent.answer());

        expect(box.value).toBe("something else entirely");

        await rewrite("second");
        await user.click(screen.getByRole("button", { name: "Send" }));
        await user.type(box, " and then");
        await act(async () => sent.answer());

        expect(box.value).toBe("and then");
    });

    it("keeps a fix prompt that arrived after the draft was edited during its send, and drops the edit", async () => {
        const user = userEvent.setup();

        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w5" />);

        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        await user.clear(box);
        await user.type(box, "run the tests");
        await user.click(screen.getByRole("button", { name: "Send" }));
        await user.clear(box);
        await user.type(box, "run the test");
        act(() => {
            prefillComposer("w5", "Fix checks on octo/hello#7");
        });
        await act(async () => sent.answer());

        expect(box.value).toBe("Fix checks on octo/hello#7");
    });

    it("shows a named fix prompt as a chip, keeps one added during a send, and keeps its text when the composer goes", async () => {
        const user = userEvent.setup();

        const view = render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w6" />);
        const box = screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        act(() => {
            prefillComposer("w6", "Fix the failing checks.", "2 failing checks");
        });
        await user.clear(box);
        await user.type(box, "start with lint");

        expect(screen.getByText("2 failing checks")).toBeTruthy();
        expect(box.value).toBe("start with lint");

        await user.click(screen.getByRole("button", { name: "Send" }));
        expect(sent.inputs.at(-1)).toMatchObject({ message: "Fix the failing checks.\n\nstart with lint" });

        await act(async () => {
            prefillComposer("w6", "Resolve the conflicts.", "Merge conflicts");
            sent.answer();
        });

        expect(screen.queryByText("2 failing checks")).toBeNull();
        expect(screen.getByText("Merge conflicts")).toBeTruthy();
        expect(box.value).toBe("");

        view.unmount();
        render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w6" />);

        expect((screen.getByLabelText("Message the worker") as HTMLTextAreaElement).value).toBe("Resolve the conflicts.");
    });

    describe("a message whose answer comes after the composer is gone", () => {
        const open = () => render(<WorkerComposer archived={false} busy={false} followUp="queue" workerId="w7" />);
        const box = () => screen.getByLabelText("Message the worker") as HTMLTextAreaElement;

        /** Sends "run the tests" and leaves before the answer. */
        const sendAndLeave = () => {
            const view = open();

            fireEvent.change(box(), { target: { value: "run the tests" } });
            fireEvent.click(screen.getByRole("button", { name: "Send" }));
            view.unmount();
        };

        it("is not kept to go out twice, and is gone for good once it was sent", async () => {
            sendAndLeave();

            const view = open();

            expect(box().value).toBe("");
            await act(async () => sent.answer());
            view.unmount();
            open();

            expect(box().value).toBe("");
        });

        it("comes back with the reason when it was refused, and is the same message when it is sent again", async () => {
            const user = userEvent.setup();

            showError.mockClear();
            sendAndLeave();
            open();
            await act(async () => sent.refuse(new Error("The worker could not be reached.")));

            expect(box().value).toBe("run the tests");
            expect(showError).toHaveBeenCalledTimes(1);
            expect(showError).toHaveBeenCalledWith(new Error("The worker could not be reached."));

            await user.click(screen.getByRole("button", { name: "Send" }));

            const [first, again] = sent.inputs.slice(-2);

            expect(again).toEqual(first);
        });
    });
});
