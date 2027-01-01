// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

/** The browser's `ClipboardItem`, which holds the promised text of one write. */
class FakeClipboardItem {
    data: Record<string, Promise<Blob>>;

    constructor(data: Record<string, Promise<Blob>>) {
        this.data = data;
    }
}

// `Promise.withResolvers` is not in this project's `lib` target.
const deferred = () => {
    let finish: () => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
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

describe("useCopyLink", () => {
    it("starts a second copy's write inside its own click when the first is still pending and the browser cannot take a promised text", async () => {
        const user = userEvent.setup();

        const first = deferred();
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async () => {
                await first.promise;
            })
            .mockResolvedValue(undefined);

        vi.stubGlobal("ClipboardItem", undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));

        // Both writes were asked for inside their own clicks, while each click's permission was active: the second does not wait for the first.
        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a", "line-b"]);

        await act(async () => {
            first.resolve();

            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });
        await passFrames();

        expect(screen.getByRole("status").textContent).toBe("line-b");
    });

    it("leaves the newest link on the clipboard when, without a promised text, the older write lands after the newer one", async () => {
        const user = userEvent.setup();

        const first = deferred();
        let clipboard = "";
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async (text) => {
                await first.promise;
                clipboard = text;
            })
            .mockImplementation(async (text) => {
                clipboard = text;
            });

        vi.stubGlobal("ClipboardItem", undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The newer write has landed; the older one is still pending and will land after it.
        expect(clipboard).toBe("line-b");

        await act(async () => {
            first.resolve();

            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });
        await passFrames();

        expect(clipboard).toBe("line-b");
        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a", "line-b", "line-b"]);
    });

    it("ends with the newest link when a third copy lands while the correction of an out-of-order write is still under way", async () => {
        const user = userEvent.setup();

        const first = deferred();
        const correction = deferred();
        let clipboard = "";
        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockImplementationOnce(async (text) => {
                await first.promise;
                clipboard = text;
            })
            .mockImplementationOnce(async (text) => {
                clipboard = text;
            })
            .mockImplementationOnce(async (text) => {
                // The correction of the older write: it lands after the third copy has.
                await correction.promise;
                clipboard = text;
            })
            .mockImplementation(async (text) => {
                clipboard = text;
            });

        vi.stubGlobal("ClipboardItem", undefined);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The older write lands after the newer one and starts its correction, which is slow.
        await act(async () => {
            first.resolve();

            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });

        // A third copy is asked for and lands while the correction is pending.
        await user.click(screen.getByRole("button", { name: "c" }));
        await act(async () => {
            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });

        await act(async () => {
            correction.resolve();

            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });
        await passFrames();

        expect(clipboard).toBe("line-c");
    });

    it("writes an idle copy synchronously inside the click, while its permission is active", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));

        // No await before this assertion: the write has already been asked for.
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText).toHaveBeenCalledWith("line-a");

        // Let the write's state update land inside act.
        await act(async () => {
            await Promise.resolve();
        });
    });

    it("reports only the latest of overlapping copies, from whichever control asked for it", async () => {
        const user = userEvent.setup();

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
            await user.click(screen.getByRole("button", { name }));
        }

        // Each write started inside its own click.
        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["one", "two", "three"]);

        await act(async () => {
            first.resolve();

            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });
        await passFrames();

        expect(screen.getByLabelText("one").textContent).toBe("none");
        expect(screen.getByLabelText("two").textContent).toBe("none");
        expect(screen.getByLabelText("three").textContent).toBe("three");
    });

    it("reports a failed write to the latest copy, not to an older one it replaced", async () => {
        const user = userEvent.setup();

        const writeText = vi
            .fn<(text: string) => Promise<void>>()
            .mockRejectedValueOnce(new Error("denied"))
            .mockRejectedValueOnce(new Error("denied"))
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
            await user.click(screen.getByRole("button", { name }));
        }

        await act(async () => {
            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });
        await passFrames();

        expect(screen.getByLabelText("one").textContent).toBe("none");
        expect(screen.getByLabelText("two").textContent).toBe("none");
        expect(screen.getByLabelText("three").textContent).toBe("failed");
    });

    it("does not show or announce an older copy when another control asked for a copy while its result waited for its frames", async () => {
        const user = userEvent.setup();

        const second = deferred();
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockReturnValueOnce(second.promise);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(
            <>
                <Control name="one" />
                <Control name="two" />
            </>,
        );

        await user.click(screen.getByRole("button", { name: "one" }));
        await act(async () => {
            for (let tick = 0; tick < 10; tick += 1) {
                await Promise.resolve();
            }
        });

        // The write of "one" has settled and its result waits for the frames; another control's copy is asked for, and is still writing.
        await user.click(screen.getByRole("button", { name: "two" }));
        await passFrames();

        expect(screen.getByLabelText("one").textContent).toBe("none");
        expect(screen.getByLabelText("two").textContent).toBe("none");

        await act(async () => {
            second.resolve();
        });
        await passFrames();

        expect(screen.getByLabelText("one").textContent).toBe("none");
        expect(screen.getByLabelText("two").textContent).toBe("two");
    });

    it("starts the second copy's write inside its own click while the first is still pending, and still leaves the newest link on the clipboard", async () => {
        const user = userEvent.setup();

        const first = deferred();
        let clipboard = "";
        const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementationOnce(async (text) => {
            await first.promise;
            clipboard = text;
        });
        const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
            const blob = await items[0]?.data["text/plain"];

            clipboard = (await blob?.text()) ?? "";
        });

        vi.stubGlobal("ClipboardItem", FakeClipboardItem);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write, writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));

        // The second write was asked for inside the second click, not after the first settled, so WebKit still counts it as user-initiated.
        expect(write).toHaveBeenCalledTimes(1);
        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a"]);
        expect(clipboard).toBe("");

        await act(async () => {
            first.resolve();

            for (let tick = 0; tick < 20; tick += 1) {
                await Promise.resolve();
            }

            await new Promise((resolve) => {
                setTimeout(resolve, 20);
            });
        });
        await passFrames();

        // It still ends in order: the first write landed first, the newest link last.
        expect(clipboard).toBe("line-b");
        expect(screen.getByRole("status").textContent).toBe("line-b");
    });

    /** A clipboard that takes a promised text (as Safari's does) after an earlier plain write; `clipboard` is what it holds at the end. */
    const promisedClipboard = (first: { promise: Promise<void> }, rejectNext = false) => {
        const state = { clipboard: "" };
        const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementationOnce(async (text) => {
            await first.promise;
            state.clipboard = text;
        });
        const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
            if (rejectNext && write.mock.calls.length === 1) {
                throw new Error("not allowed");
            }

            const blob = await items[0]?.data["text/plain"];

            state.clipboard = (await blob?.text()) ?? "";
        });

        vi.stubGlobal("ClipboardItem", FakeClipboardItem);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write, writeText } });

        return { state, write, writeText };
    };

    const settleAll = async () => {
        await act(async () => {
            for (let tick = 0; tick < 20; tick += 1) {
                await Promise.resolve();
            }

            await new Promise((resolve) => {
                setTimeout(resolve, 20);
            });
        });
    };

    it("drops every copy of a view that was waiting for the clipboard when the view goes, not only its last one", async () => {
        const user = userEvent.setup();

        const first = deferred();
        const { state, write } = promisedClipboard(first);
        const { unmount: leaveOther } = render(<Control name="other" />);

        await user.click(screen.getByRole("button", { name: "other" }));

        const view = render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));
        expect(write).toHaveBeenCalledTimes(2);
        view.unmount();

        first.resolve();
        await settleAll();

        // Neither line of the gone view is written: the clipboard keeps the link that was on its way when they were asked for.
        expect(state.clipboard).toBe("other");
        leaveOther();
    });

    it("never gives an older copy the link of a newer view that closed: a write carries only its own link, or none when its view is gone", async () => {
        const user = userEvent.setup();

        const first = deferred();
        const gate = deferred();
        const written: string[] = [];
        const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementationOnce(async (text) => {
            await first.promise;
            written.push(text);
        });
        const write = vi.fn(async (items: { data: Record<string, Promise<Blob>> }[]) => {
            const blob = await items[0]?.data["text/plain"];

            // The browser takes its time after it has the text: the newer view closes in between.
            await gate.promise;
            written.push((await blob?.text()) ?? "");
        });

        vi.stubGlobal("ClipboardItem", FakeClipboardItem);
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write, writeText } });
        render(<Control name="other" />);
        await user.click(screen.getByRole("button", { name: "other" }));

        render(<Control name="older" />);
        await user.click(screen.getByRole("button", { name: "older" }));

        const { unmount: closeNewer } = render(<Control name="newer" />);

        await user.click(screen.getByRole("button", { name: "newer" }));
        first.resolve();
        await settleAll();
        // The older write has its text and waits on the browser; the newer view goes now.
        closeNewer();
        gate.resolve();
        await settleAll();

        expect(written).toEqual(["other", "older"]);
    });

    it("keeps a later copy behind the write before it when a deferred write fails early, so the older write cannot land after the newer one", async () => {
        const user = userEvent.setup();

        const first = deferred();
        const { state, write, writeText } = promisedClipboard(first, true);

        render(<Harness />);
        await user.click(screen.getByRole("button", { name: "a" }));
        await user.click(screen.getByRole("button", { name: "b" }));
        await act(async () => {
            await Promise.resolve();
        });
        await user.click(screen.getByRole("button", { name: "c" }));

        // The failed second write did not free the clipboard: the third waits behind the first, in its own click, and nothing is written plainly.
        expect(write).toHaveBeenCalledTimes(2);
        expect(writeText.mock.calls.map(([text]) => text)).toEqual(["line-a"]);

        first.resolve();
        await settleAll();

        expect(state.clipboard).toBe("line-c");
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
        const user = userEvent.setup();

        const second = deferred();
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValueOnce(undefined).mockReturnValueOnce(second.promise);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<Harness />);

        await user.click(screen.getByRole("button", { name: "a" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The write of "a" has settled and its result waits for the frames; "b" starts, and its write is still pending.
        expect(screen.getByRole("status").textContent).toBe("none");

        await user.click(screen.getByRole("button", { name: "b" }));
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
        const user = userEvent.setup();

        const writeText = vi.fn<(text: string) => Promise<void>>().mockImplementation(write);

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        render(<StatusHarness />);

        const status = screen.getByRole("status");

        await click("copy");

        expect(status.textContent).toBe(message);

        // The second copy settles in the same frame as its click, with no frame between the clear and the result.
        await user.click(screen.getByRole("button", { name: "copy" }));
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
