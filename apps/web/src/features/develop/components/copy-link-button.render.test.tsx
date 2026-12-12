// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CopyLinkStatus, useCopyLink } from "./copy-link-button";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

/** Two copy buttons sharing one outcome, as the lines of a diff do. The output shows what the outcome holds. */
const Harness = () => {
    const { copiedUrl, copy, outcome } = useCopyLink();

    return (
        <div>
            <button
                onClick={() => {
                    copy("line-a");
                }}
                type="button"
            >
                a
            </button>
            <button
                onClick={() => {
                    copy("line-b");
                }}
                type="button"
            >
                b
            </button>
            <button
                onClick={() => {
                    copy("line-c");
                }}
                type="button"
            >
                c
            </button>
            <output>{copiedUrl ?? outcome?.status ?? "none"}</output>
        </div>
    );
};

/** One copy control with a result of its own, as a separate button in another row has: copies its name, shows what it holds. */
const Control = ({ name }: { name: string }) => {
    const { copiedUrl, copy, outcome } = useCopyLink();

    return (
        <>
            <button
                onClick={() => {
                    copy(name);
                }}
                type="button"
            >
                {name}
            </button>
            <output aria-label={name}>{copiedUrl ?? outcome?.status ?? "none"}</output>
        </>
    );
};

// `Promise.withResolvers` is not in this project's `lib` target.
const deferred = () => {
    let finish: () => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
    const promise = new Promise<void>((resolve) => {
        finish = resolve;
    });

    return { promise, resolve: finish };
};

/** Animation frames the test runs by hand, so it decides when a frame passes. */
const frameQueue = { callbacks: new Map<number, () => void>(), nextId: 0 };

/** Runs the frame callbacks that are waiting now; a callback that asks for another frame gets it on the next call. */
const runFrame = async () => {
    const waiting = [...frameQueue.callbacks.entries()];

    frameQueue.callbacks = new Map();
    await act(async () => {
        for (const [, callback] of waiting) {
            callback();
        }
    });
};

/** Lets the two frames pass that come between a settled write and its result. */
const passFrames = async () => {
    await runFrame();
    await runFrame();
};

const click = async (name: string) => {
    fireEvent.click(screen.getByRole("button", { name }));
    // The clipboard write settles after a few microtasks; let it settle.
    await act(async () => {
        await Promise.resolve();
    });
    // The result is set two frames after the write settled.
    await passFrames();
};

beforeEach(() => {
    frameQueue.callbacks = new Map();
    frameQueue.nextId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
        frameQueue.nextId += 1;
        frameQueue.callbacks.set(frameQueue.nextId, callback);

        return frameQueue.nextId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
        frameQueue.callbacks.delete(id);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const CancelHarness = () => {
    const { cancelQueued, copy } = useCopyLink();

    return (
        <div>
            <button
                onClick={() => {
                    copy("line-a");
                }}
                type="button"
            >
                a
            </button>
            <button
                onClick={() => {
                    copy("line-b");
                }}
                type="button"
            >
                b
            </button>
            <button onClick={cancelQueued} type="button">
                revoke
            </button>
        </div>
    );
};

describe("useCopyLink", () => {
    it("writes the copies in the order they were started and leaves the last one on the clipboard", async () => {
        const first = deferred();
        const second = deferred();
        let clipboard = "";
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async (text) => {
                await first.promise;
                clipboard = text;
            })
            .mockImplementationOnce(async (text) => {
                await second.promise;
                clipboard = text;
            });

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await click("a");
        await click("b");

        // The later copy has not started writing while the earlier one is still pending.
        expect(writeText).toHaveBeenCalledTimes(1);

        // The later copy's own write is ready first, but it only runs after the earlier one has settled.
        second.resolve();
        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).toHaveBeenCalledTimes(1);

        await act(async () => {
            first.resolve();
        });
        await passFrames();

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a", "line-b"]);
        expect(clipboard).toBe("line-b");
        expect(screen.getByRole("status").textContent).toBe("line-b");
    });

    it("writes an idle copy synchronously inside the click, while its permission is active", async () => {
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        fireEvent.click(screen.getByRole("button", { name: "a" }));

        // No await before this assertion: the write has already been asked for.
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith("line-a");

        // Let the write's state update land inside act.
        await act(async () => {
            await Promise.resolve();
        });
    });

    it("keeps only the latest copy made while a write is pending, and writes it once", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await click("a");
        await click("b");
        await click("c");

        expect(writeText).toHaveBeenCalledTimes(1);

        await act(async () => {
            first.resolve();
        });
        await passFrames();

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a", "line-c"]);
        expect(screen.getByRole("status").textContent).toBe("line-c");
    });

    it("does not write a copy that a view left waiting behind another write when that view is gone", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        const { unmount: leaveFirst } = render(<Harness />);

        await click("a");
        leaveFirst();

        const { unmount: leaveSecond } = render(<Harness />);

        await click("b");
        leaveSecond();
        await act(async () => {
            first.resolve();
        });
        await passFrames();

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a"]);
    });

    it("does not start a waiting write for a view that went in the same commit as the write before it settled", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        const { unmount } = render(<Harness />);

        await click("a");
        await click("b");
        // The write in flight settles in the very act that removes the view.
        await act(async () => {
            first.resolve();
            unmount();
        });

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a"]);
    });

    it("drops a waiting write when the view stops offering links", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<CancelHarness />);

        await click("a");
        await click("b");
        fireEvent.click(screen.getByRole("button", { name: "revoke" }));
        await act(async () => {
            first.resolve();
        });

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a"]);
    });

    it("reports no copy for a request that another control replaced while it waited, and reports the one that wrote", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(
            <>
                <Control name="one" />
                <Control name="two" />
                <Control name="three" />
            </>,
        );

        for (const name of ["one", "two", "three"]) {
            fireEvent.click(screen.getByRole("button", { name }));
        }

        await act(async () => {
            first.resolve();
        });
        await passFrames();

        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["one", "three"]);
        expect(screen.getByLabelText("one").textContent).toBe("one");
        expect(screen.getByLabelText("two").textContent).toBe("none");
        expect(screen.getByLabelText("three").textContent).toBe("three");
    });

    it("reports a failed write to the request that wrote, not to the one it replaced", async () => {
        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockRejectedValueOnce(new Error("denied"));

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(
            <>
                <Control name="one" />
                <Control name="two" />
                <Control name="three" />
            </>,
        );

        for (const name of ["one", "two", "three"]) {
            fireEvent.click(screen.getByRole("button", { name }));
        }

        await act(async () => {
            first.resolve();
        });
        await passFrames();

        expect(screen.getByLabelText("two").textContent).toBe("none");
        expect(screen.getByLabelText("three").textContent).toBe("failed");
    });

    it("clears the result while a repeated copy is written, so the same result is announced again", async () => {
        const second = deferred();
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockReturnValueOnce(second.promise);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await click("a");

        expect(screen.getByRole("status").textContent).toBe("line-a");

        await click("a");

        expect(screen.getByRole("status").textContent).toBe("none");

        await act(async () => {
            second.resolve();
        });
        await passFrames();

        expect(screen.getByRole("status").textContent).toBe("line-a");
    });

    it("cancels a result still waiting for its frames when a newer copy starts", async () => {
        const second = deferred();
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockReturnValueOnce(second.promise);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        fireEvent.click(screen.getByRole("button", { name: "a" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The write of "a" has settled and its result waits for the frames; "b" starts, and its write is still pending.
        expect(screen.getByRole("status").textContent).toBe("none");

        fireEvent.click(screen.getByRole("button", { name: "b" }));
        await passFrames();

        // The frames of "a" have passed, and it did not set its result: its wait was cancelled when "b" started.
        expect(screen.getByRole("status").textContent).toBe("none");

        await act(async () => {
            second.resolve();
        });
        await passFrames();

        expect(screen.getByRole("status").textContent).toBe("line-b");
    });
});

/** One copy button and the live region that announces its outcome, as a single control has them. */
const StatusHarness = () => {
    const { copy, outcome } = useCopyLink();

    return (
        <div>
            <button
                onClick={() => {
                    copy("link");
                }}
                type="button"
            >
                copy
            </button>
            <CopyLinkStatus outcome={outcome} />
        </div>
    );
};

describe("CopyLinkStatus", () => {
    it.each([
        { message: "Link copied", write: () => Promise.resolve() },
        { message: "Could not copy the link", write: () => Promise.reject(new Error("denied")) },
    ])("draws the live region empty before it sets the same result again: $message", async ({ message, write }) => {
        const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementation(write);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<StatusHarness />);

        const status = screen.getByRole("status");

        await click("copy");

        expect(status.textContent).toBe(message);

        // The second copy settles in the same frame as its click, with no frame between the clear and the result.
        fireEvent.click(screen.getByRole("button", { name: "copy" }));
        await act(async () => {
            await Promise.resolve();
        });

        expect(status.textContent).toBe("");

        await runFrame();

        // The empty region has been through a frame, but the result is not set yet.
        expect(status.textContent).toBe("");

        await runFrame();

        expect(status.textContent).toBe(message);
    });
});
