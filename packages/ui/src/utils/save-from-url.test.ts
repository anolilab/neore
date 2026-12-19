// @vitest-environment jsdom

/**
 * A file is fetched into a blob before it is saved, so the browser keeps its name (a cross-origin `download` link
 * would not); a failed fetch opens the URL, as the plain link did; a modified click keeps the link's own behaviour.
 */
import type { MouseEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HEADERS_DEADLINE_MS, safeImageDownloadUrl, saveFromUrl, saveName, saveOnClick, STALL_MS } from "./save-from-url";

// One spy for the whole file, cleared before each test: every click's `this` is the anchor the helper made.
const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

/** The links the helper clicked. */
const clickedLinks = () =>
    (clickSpy.mock.contexts as HTMLAnchorElement[]).map((anchor) => {
        return { download: anchor.download, href: anchor.href, target: anchor.target };
    });

const createObjectURL = vi.fn((_blob: Blob): string => "blob:https://app.test/1");

/** A URL class with stubbed blob methods. A subclass, so the real `URL` is left untouched for the tests that do not stub it. */
class BlobUrl extends URL {
    static override readonly createObjectURL = createObjectURL;

    static override readonly revokeObjectURL = (): void => {};
}

beforeEach(() => {
    clickSpy.mockClear();
    createObjectURL.mockClear();
    vi.stubGlobal("URL", BlobUrl);
});

afterEach(() => {
    vi.unstubAllGlobals();
});

const answer = (body: string, type: string, ok = true) =>
    vi.fn(async () => {
        return { blob: async () => new Blob([body], { type }), body: null, ok, status: ok ? 200 : 403 };
    });

describe(saveName, () => {
    it.each([
        ["report.pdf", "application/pdf", "report.pdf"],
        ["chart", "image/png", "chart.png"],
        ["voice", "audio/ogg", "voice.ogg"],
        ["clip", "video/quicktime", "clip.mov"],
        ["Report", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "Report.docx"],
        ["Budget", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Budget.xlsx"],
        ["manifest.webmanifest", "application/json", "manifest.webmanifest"],
        [undefined, "image/jpeg; charset=binary", "download.jpg"],
        ["  ", undefined, "download"],
        ["notes", "application/x-unknown", "notes"],
    ])("%s of type %s is saved as %s", (filename, type, expected) => {
        expect(saveName(filename, type)).toBe(expected);
    });

    it("uses the fallback name when there is no file name", () => {
        expect(saveName(undefined, "image/webp", "image")).toBe("image.webp");
        expect(saveName(undefined, "constructor", "image")).toBe("image");
    });
});

describe(safeImageDownloadUrl, () => {
    it.each(["https://api.test/agent-files/a?sig=1", "blob:https://app.test/1", "data:image/png;base64,iVBORw0KGgo=", "data:image/jpeg;base64,/9j/"])(
        "links %s",
        (url) => {
            expect(safeImageDownloadUrl(url)).toBe(url);
        },
    );

    it.each([
        ["javascript", ":alert(document.domain)"].join(""),
        "data:text/html,<b>x</b>",
        "data:image/svg+xml,<svg onload=alert(1)>",
        "file:///etc/passwd",
        "DATA:text/html,<b>x</b>",
        " data:text/html,<b>x</b>",
        "Data:image/svg+xml,<svg>",
    ])("links nothing for %s", (url) => {
        expect(safeImageDownloadUrl(url)).toBeUndefined();
    });
});

/** A fetch that fails once for the file, then serves it; the retry tests share this sequence. */
const failThenSave = () =>
    vi
        .fn()
        .mockImplementationOnce(answer("", "text/plain", false))
        .mockImplementationOnce(answer("rows", "text/csv"));

describe(saveFromUrl, () => {
    it("fetches the file and saves the blob under its name", async () => {
        const fetchMock = answer("%PDF", "application/pdf");
        const onFailure = vi.fn();

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl("https://api.test/agent-files/abc?sig=1", "report.pdf", undefined, { onFailure });

        expect(fetchMock).toHaveBeenCalledWith("https://api.test/agent-files/abc?sig=1", expect.objectContaining({ referrerPolicy: "no-referrer" }));
        expect(clickedLinks()).toEqual([{ download: "report.pdf", href: "blob:https://app.test/1", target: "" }]);
        expect(onFailure).not.toHaveBeenCalled();
    });

    it("saves a data URL through the link itself, named from its type, without a fetch", async () => {
        const fetchMock = vi.fn();

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl("data:image/png;base64,iVBORw0KGgo=", undefined, "screenshot");

        expect(fetchMock).not.toHaveBeenCalled();
        expect(clickedLinks()).toEqual([{ download: "screenshot.png", href: "data:image/png;base64,iVBORw0KGgo=", target: "" }]);
    });

    it("names a nameless file from its type", async () => {
        vi.stubGlobal("fetch", answer("png", "image/png"));
        await saveFromUrl("https://api.test/agent-files/abc?sig=1", undefined, "image");

        expect(clickedLinks()[0]?.download).toBe("image.png");
    });

    it("names a nameless file from the first media type of a combined Content-Type", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                const body = new ReadableStream<Uint8Array>({
                    start: (controller) => {
                        controller.enqueue(new TextEncoder().encode("png"));
                        controller.close();
                    },
                });

                return { body, headers: new Headers({ "content-type": "image/png, text/plain" }), ok: true, status: 200 };
            }),
        );
        await saveFromUrl("https://api.test/agent-files/abc?sig=1", undefined, "image");

        expect(clickedLinks()[0]?.download).toBe("image.png");
    });

    it("opens the URL in a new tab when the file cannot be fetched", async () => {
        vi.stubGlobal("fetch", answer("", "text/plain", false));
        await saveFromUrl("https://api.test/agent-files/abc?sig=1", "notes.txt");

        expect(clickedLinks()).toEqual([{ download: "notes.txt", href: "https://api.test/agent-files/abc?sig=1", target: "_blank" }]);
    });

    it("calls onFailure once, before the new tab opens, when the fetch throws", async () => {
        // The fallback has not run yet when the callback runs. Record that here, and assert it below: an assertion made
        // inside the callback would be swallowed by the helper's own guard around the callback.
        const clicksWhenFailureSeen: number[] = [];
        const onFailure = vi.fn(() => {
            clicksWhenFailureSeen.push(clickedLinks().length);
        });

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch");
            }),
        );
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        expect(clicksWhenFailureSeen).toEqual([0]);
        expect(onFailure).toHaveBeenCalledTimes(1);
        expect(clickedLinks()).toEqual([{ download: "x.csv", href: "https://api.test/x", target: "_blank" }]);
    });

    it("tells every caller that shared a failing save, and opens the new tab once if any of them wants one", async () => {
        // The viewer asks for no new tab; the chip asks for one. Both joined the same request, which fails once.
        const viewer = vi.fn();
        const chip = vi.fn();

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch");
            }),
        );
        const first = saveFromUrl("https://api.test/shared.pdf", "shared.pdf", undefined, { fallback: false, onFailure: viewer });
        const second = saveFromUrl("https://api.test/shared.pdf", "shared.pdf", undefined, { onFailure: chip });

        await Promise.all([first, second]);

        expect(viewer).toHaveBeenCalledTimes(1);
        expect(chip).toHaveBeenCalledTimes(1);
        expect(clickedLinks()).toEqual([{ download: "shared.pdf", href: "https://api.test/shared.pdf", target: "_blank" }]);
    });

    it("does not abort a shared save at the first caller's one second when a joining caller waits longer for the headers", async () => {
        vi.useFakeTimers();
        // The headers arrive after two seconds: the first caller's default one-second wait would give up, a joiner's waits on.
        let respond: ((response: Response) => void) | undefined;
        const onFailure = vi.fn();

        vi.stubGlobal(
            "fetch",
            vi.fn(
                (_url: string, init?: RequestInit) =>
                    new Promise<Response>((resolve, reject) => {
                        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                        respond = resolve;
                    }),
            ),
        );

        const first = saveFromUrl("https://api.test/slow.pdf", "slow.pdf", undefined, { fallback: false, onFailure });
        const second = saveFromUrl("https://api.test/slow.pdf", "slow.pdf", undefined, { fallback: false, headersDeadlineMs: null });

        vi.advanceTimersByTime(2000);
        respond?.(new Response("%PDF", { headers: { "content-type": "application/pdf" } }));
        await first;
        await second;
        vi.useRealTimers();

        expect(onFailure).not.toHaveBeenCalled();
        expect(clickedLinks()).toEqual([expect.objectContaining({ download: "slow.pdf", href: "blob:https://app.test/1" })]);
    });

    it("gives a joining caller that wants a new tab its own one-second wait, not the viewer's longer one", async () => {
        vi.useFakeTimers();
        const failure = vi.fn();
        let respond: ((response: Response) => void) | undefined;

        vi.stubGlobal(
            "fetch",
            vi.fn(
                (_url: string, init?: RequestInit) =>
                    new Promise<Response>((resolve, reject) => {
                        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                        respond = resolve;
                    }),
            ),
        );

        // The viewer starts with no tab and a long wait; the chip joins wanting a tab, with its own one-second wait.
        const viewer = saveFromUrl("https://api.test/chip.pdf", "chip.pdf", undefined, { fallback: false, headersDeadlineMs: 30_000, onFailure: failure });
        const chip = saveFromUrl("https://api.test/chip.pdf", "chip.pdf", undefined, { headersDeadlineMs: 1000 });

        vi.advanceTimersByTime(1000);
        vi.useRealTimers();
        respond?.(new Response("%PDF"));
        await Promise.all([viewer, chip]);

        // The shared fetch was given up at the chip's one second, so the failure reached the viewer then, and the tab opened once.
        expect(failure).toHaveBeenCalledTimes(1);
        expect(clickedLinks()).toEqual([{ download: "chip.pdf", href: "https://api.test/chip.pdf", target: "_blank" }]);
    });

    // eslint-disable-next-line no-script-url -- the scheme under test
    it.each(["javascript:alert(1)", "file:///etc/passwd", "ftp://files.test/a.txt"])("neither fetches nor opens %s", async (url) => {
        const fetchMock = vi.fn();

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl(url, "a.txt");

        expect(fetchMock).not.toHaveBeenCalled();
        expect(clickedLinks()).toEqual([]);
    });

    it("fetches a second click on the same file only once", async () => {
        const fetchMock = answer("a", "text/plain");

        vi.stubGlobal("fetch", fetchMock);
        await Promise.all([saveFromUrl("https://api.test/a", "a.txt"), saveFromUrl("https://api.test/a", "a.txt")]);
        await saveFromUrl("https://api.test/a", "a.txt");

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(clickedLinks()).toHaveLength(2);
    });

    it("still opens the new tab when onFailure throws", async () => {
        const onFailure = vi.fn(() => {
            throw new Error("the notice failed");
        });

        vi.stubGlobal("fetch", answer("", "text/plain", false));
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        expect(onFailure).toHaveBeenCalledTimes(1);
        expect(clickedLinks()).toEqual([{ download: "x.csv", href: "https://api.test/x", target: "_blank" }]);
    });

    it("saves once when two retries of a failed save start together", async () => {
        const retries: Promise<void>[] = [];
        const onFailure = vi.fn(() => {
            retries.push(saveFromUrl("https://api.test/x", "x.csv"), saveFromUrl("https://api.test/x", "x.csv"));
        });
        const fetchMock = failThenSave();

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        await Promise.all(retries);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(onFailure).toHaveBeenCalledTimes(1);
        // The replacement takes over: the only download is the blob, with no fallback link beside it.
        expect(clickedLinks()).toEqual([{ download: "x.csv", href: "blob:https://app.test/1", target: "" }]);
    });

    it("handles a failure notice that rejects through a plain thenable", async () => {
        // The notice stays pending until the test rejects it. The fallback must open while it is still pending, and the
        // save must resolve without waiting for the notice: an implementation that awaited the notice would leave `settled`
        // false here.
        let rejectNotice: (reason: unknown) => void = () => {};
        const subscribe = vi.fn((_resolve: unknown, reject: (reason: unknown) => void) => {
            rejectNotice = reject;
        });
        const pendingNotice = {};

        // eslint-disable-next-line unicorn/no-thenable -- a thenable that is not this realm's Promise is the case under test
        Object.defineProperty(pendingNotice, "then", { value: subscribe });

        const onFailure = vi.fn(() => pendingNotice as unknown as void);

        vi.useFakeTimers();
        vi.stubGlobal("fetch", failThenSave());

        let settled = false;
        const saving = saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        saving
            .finally(() => {
                settled = true;
            })
            .catch(() => undefined);

        try {
            // Drains every pending continuation of the failed fetch on the fake clock, with the notice still pending.
            await vi.advanceTimersByTimeAsync(0);

            expect(onFailure).toHaveBeenCalledOnce();
            expect(subscribe).toHaveBeenCalledOnce();
            expect(clickedLinks()).toEqual([{ download: "x.csv", href: "https://api.test/x", target: "_blank" }]);
            expect(settled).toBe(true);
        } finally {
            // Released even when an assertion fails, so the save settles and the fake clock is restored even if the save rejects.
            rejectNotice(new Error("notice failed"));

            try {
                await saving;
            } finally {
                vi.useRealTimers();
            }
        }
    });

    describe("body stall", () => {
        const bytes = (text: string) => new TextEncoder().encode(text);

        /** A 200 response whose body is `body`. */
        const streaming = (body: ReadableStream<Uint8Array>) => {
            return { body, headers: new Headers({ "content-type": "text/plain" }), ok: true, status: 200 };
        };

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it.each([
            ["after one chunk", true],
            ["before any byte", false],
        ])("aborts a body that stops delivering bytes %s, reports it, and lets the URL be saved again", async (_when, sendsChunk) => {
            // Each case has its own URL: a save left pending by one case must not hold the other case's URL in flight.
            const url = `https://api.test/stuck-${sendsChunk ? "after-chunk" : "before-byte"}`;
            const onFailure = vi.fn();
            const signals: AbortSignal[] = [];
            const fetchMock = vi
                .fn()
                .mockImplementationOnce(async (_url: string, init: RequestInit) => {
                    signals.push(init.signal as AbortSignal);

                    // Silence, after at most one chunk: the stream neither delivers nor ends, until the fetch is aborted,
                    // which errors a real response body and so rejects its pending read.
                    return streaming(
                        new ReadableStream<Uint8Array>({
                            pull: async (controller) => {
                                init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });

                                if (sendsChunk) {
                                    controller.enqueue(bytes("part"));
                                }

                                await new Promise(() => {});
                            },
                        }),
                    );
                })
                .mockImplementationOnce(answer("whole", "text/plain"));

            vi.stubGlobal("fetch", fetchMock);

            const saving = saveFromUrl(url, "stuck.txt", undefined, { onFailure });

            await vi.advanceTimersByTimeAsync(STALL_MS - 1);

            expect(signals[0]?.aborted).toBe(false);
            expect(onFailure).not.toHaveBeenCalled();

            // Checked before awaiting the save: a missed abort fails here instead of leaving the save pending.
            await vi.advanceTimersByTimeAsync(1);

            expect(signals[0]?.aborted).toBe(true);

            await saving;

            expect(onFailure).toHaveBeenCalledTimes(1);
            expect(clickedLinks()).toEqual([{ download: "stuck.txt", href: url, target: "_blank" }]);

            // The in-flight entry is released: a second save starts a new request.
            await saveFromUrl(url, "stuck.txt", undefined, { onFailure });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(onFailure).toHaveBeenCalledTimes(1);
            expect(clickedLinks()[1]).toEqual({ download: "stuck.txt", href: "blob:https://app.test/1", target: "" });
        });

        it("aborts a body that only ever delivers empty chunks, since they carry no bytes", async () => {
            const onFailure = vi.fn();
            const signals: AbortSignal[] = [];

            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init: RequestInit) => {
                    signals.push(init.signal as AbortSignal);

                    // An empty chunk every third of the stall interval: each arrives before the deadline, yet no byte does.
                    return streaming(
                        new ReadableStream<Uint8Array>({
                            pull: async (controller) => {
                                init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
                                await new Promise((resolve) => {
                                    setTimeout(resolve, STALL_MS / 3);
                                });
                                controller.enqueue(new Uint8Array(0));
                            },
                        }),
                    );
                }),
            );

            const saving = saveFromUrl("https://api.test/empty", "empty.txt", undefined, { onFailure });

            await vi.advanceTimersByTimeAsync(STALL_MS - 1);

            expect(signals[0]?.aborted).toBe(false);

            await vi.advanceTimersByTimeAsync(1);

            expect(signals[0]?.aborted).toBe(true);

            await saving;

            expect(onFailure).toHaveBeenCalledTimes(1);
        });

        it("saves a body that arrives slowly but steadily", async () => {
            const onFailure = vi.fn();
            const chunkEveryMs = STALL_MS - 1000;
            const chunks = 5;
            let signal: AbortSignal | undefined;
            let sent = 0;

            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init: RequestInit) => {
                    signal = init.signal ?? undefined;

                    return streaming(
                        new ReadableStream<Uint8Array>({
                            pull: async (controller) => {
                                await new Promise((resolve) => {
                                    setTimeout(resolve, chunkEveryMs);
                                });

                                sent += 1;
                                controller.enqueue(bytes(`chunk${sent};`));

                                if (sent === chunks) {
                                    controller.close();
                                }
                            },
                        }),
                    );
                }),
            );

            const saving = saveFromUrl("https://api.test/slow-body", "slow.txt", undefined, { onFailure });

            // Longer in total than STALL_MS, yet no gap between chunks reaches it.
            await vi.advanceTimersByTimeAsync(chunkEveryMs * chunks);
            await saving;

            expect(chunkEveryMs * chunks).toBeGreaterThan(STALL_MS);
            expect(signal?.aborted).toBe(false);

            // The stall timer is cleared at the end of the body: it must not fire after the save.
            await vi.advanceTimersByTimeAsync(STALL_MS * 2);

            expect(signal?.aborted).toBe(false);
            expect(onFailure).not.toHaveBeenCalled();

            const saved: Blob | undefined = createObjectURL.mock.calls[0]?.[0];

            if (!saved) {
                throw new Error("the save did not create a blob");
            }

            const blob: Blob = saved;

            // Distinct chunks: the saved bytes must be the chunks in arrival order, not merely the right length.
            // Read on real timers: the fake clock would hold back the read's own timers.
            vi.useRealTimers();

            expect(await blob.text()).toBe(Array.from({ length: chunks }, (_, index) => `chunk${index + 1};`).join(""));
            expect(blob.type).toBe("text/plain");
            expect(clickedLinks()).toEqual([{ download: "slow.txt", href: "blob:https://app.test/1", target: "" }]);
        });
    });

    describe("deadline", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("opens the URL while the click still counts when the headers are late", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(
                    async (_url: string, init: RequestInit) =>
                        await new Promise((_resolve, reject) => {
                            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
                        }),
                ),
            );

            const saving = saveFromUrl("https://api.test/slow", "slow.pdf");

            await vi.advanceTimersByTimeAsync(HEADERS_DEADLINE_MS);
            await saving;

            expect(clickedLinks()).toEqual([{ download: "slow.pdf", href: "https://api.test/slow", target: "_blank" }]);
        });

        it("lets a long body finish once the headers are in", async () => {
            let signal: AbortSignal | undefined;

            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init: RequestInit) => {
                    signal = init.signal ?? undefined;

                    return {
                        blob: async () => {
                            await new Promise((resolve) => {
                                setTimeout(resolve, HEADERS_DEADLINE_MS * 10);
                            });

                            return new Blob(["big"], { type: "video/mp4" });
                        },
                        body: null,
                        ok: true,
                        status: 200,
                    };
                }),
            );

            const saving = saveFromUrl("https://api.test/big", "big.mp4");

            await vi.advanceTimersByTimeAsync(HEADERS_DEADLINE_MS * 10);
            await saving;

            expect(signal?.aborted).toBe(false);
            expect(clickedLinks()).toEqual([{ download: "big.mp4", href: "blob:https://app.test/1", target: "" }]);
        });

        it("waits for slow headers when the caller asks for no deadline, and saves the blob", async () => {
            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init: RequestInit) => {
                    await new Promise((resolve) => {
                        setTimeout(resolve, HEADERS_DEADLINE_MS * 5);
                    });

                    if (init.signal?.aborted) {
                        throw new DOMException("aborted", "AbortError");
                    }

                    return { blob: async () => new Blob(["%PDF"], { type: "application/pdf" }), body: null, ok: true, status: 200 };
                }),
            );

            const saving = saveFromUrl("https://api.test/vault", "contract.pdf", undefined, { headersDeadlineMs: null });

            await vi.advanceTimersByTimeAsync(HEADERS_DEADLINE_MS * 5);
            await saving;

            expect(clickedLinks()).toEqual([{ download: "contract.pdf", href: "blob:https://app.test/1", target: "" }]);
        });
    });
});

describe(saveOnClick, () => {
    const click = (overrides: Partial<Record<"altKey" | "button" | "ctrlKey" | "defaultPrevented" | "metaKey" | "shiftKey", unknown>> = {}) => {
        const event = {
            altKey: false,
            button: 0,
            ctrlKey: false,
            defaultPrevented: false,
            metaKey: false,
            preventDefault: vi.fn(),
            shiftKey: false,
            ...overrides,
        };

        return event as unknown as MouseEvent<HTMLAnchorElement> & { preventDefault: ReturnType<typeof vi.fn> };
    };

    it("takes over a plain click and saves the file", async () => {
        const fetchMock = answer("a", "text/plain");

        vi.stubGlobal("fetch", fetchMock);

        const event = click();

        saveOnClick("https://api.test/a", "a.txt")(event);
        await vi.waitFor(() => {
            expect(clickedLinks()).toHaveLength(1);
        });

        expect(event.preventDefault).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("forwards its options to the save: no header deadline, and the failure callback", async () => {
        // `saveOnClick` returns nothing to await, so the fake clock drives the save. A response held past the default
        // header deadline is still waiting only if `headersDeadlineMs: null` reached the save; the failure callback then
        // runs once, and the fallback opens the URL in a new tab.
        vi.useFakeTimers();

        try {
            const onFailure = vi.fn();
            let signal: AbortSignal | null | undefined;

            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: string, init?: RequestInit) => {
                    signal = init?.signal;

                    // Headers arrive well past the default deadline; an aborted signal would not reach the response.
                    await new Promise((resolve) => {
                        setTimeout(resolve, HEADERS_DEADLINE_MS * 5);
                    });

                    return new Response("", { status: 403 });
                }),
            );

            saveOnClick("https://api.test/a", "a.txt", undefined, { headersDeadlineMs: null, onFailure })(click());
            await vi.runAllTimersAsync();

            expect(signal?.aborted).toBe(false);
            expect(onFailure).toHaveBeenCalledTimes(1);
            expect(clickedLinks()).toEqual([{ download: "a.txt", href: "https://api.test/a", target: "_blank" }]);
        } finally {
            vi.useRealTimers();
        }
    });

    it.each([
        ["a middle click", { button: 1 }],
        ["a click with Ctrl", { ctrlKey: true }],
        ["a click with Cmd", { metaKey: true }],
        ["a click with Shift", { shiftKey: true }],
        ["a click already handled", { defaultPrevented: true }],
    ])("leaves %s to the link", (_label, overrides) => {
        const fetchMock = vi.fn();

        vi.stubGlobal("fetch", fetchMock);

        const event = click(overrides);

        saveOnClick("https://api.test/a", "a.txt")(event);

        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("leaves a link with no URL alone", () => {
        const event = click();

        saveOnClick(undefined, "a.txt")(event);

        expect(event.preventDefault).not.toHaveBeenCalled();
    });
});
