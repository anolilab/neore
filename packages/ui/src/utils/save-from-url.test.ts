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

beforeEach(() => {
    clickSpy.mockClear();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:https://app.test/1", revokeObjectURL: () => {} }));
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

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl("https://api.test/agent-files/abc?sig=1", "report.pdf");

        expect(fetchMock).toHaveBeenCalledWith("https://api.test/agent-files/abc?sig=1", expect.objectContaining({ referrerPolicy: "no-referrer" }));
        expect(clickedLinks()).toEqual([{ download: "report.pdf", href: "blob:https://app.test/1", target: "" }]);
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

    it("opens the URL in a new tab when the fetch throws", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("Failed to fetch");
            }),
        );
        await saveFromUrl("https://api.test/x", "x.csv");

        expect(clickedLinks()[0]?.target).toBe("_blank");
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

    it("calls onFailure once, before the new tab opens, when the fetch fails", async () => {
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

    it("still opens the new tab when onFailure throws", async () => {
        const onFailure = vi.fn(() => {
            throw new Error("the notice failed");
        });

        vi.stubGlobal("fetch", answer("", "text/plain", false));
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        expect(onFailure).toHaveBeenCalledTimes(1);
        expect(clickedLinks()).toEqual([{ download: "x.csv", href: "https://api.test/x", target: "_blank" }]);
    });

    it("starts a new request when onFailure retries the same URL", async () => {
        let retry: Promise<void> | undefined;
        const onFailure = vi.fn(() => {
            if (onFailure.mock.calls.length === 1) {
                retry = saveFromUrl("https://api.test/x", "x.csv");
            }
        });
        const fetchMock = failThenSave();

        vi.stubGlobal("fetch", fetchMock);
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });
        await retry;

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(onFailure).toHaveBeenCalledTimes(1);
        // The replacement save takes over: no fallback link next to it.
        expect(clickedLinks()).toEqual([{ download: "x.csv", href: "blob:https://app.test/1", target: "" }]);
    });

    it("handles a failure notice that rejects through a thenable from another realm", async () => {
        // A thenable is not an instance of this realm's Promise, so only a thenable-aware check sees its rejection.
        // The notice's rejection is only seen when something subscribes to it: the assertion on `then` below is what fails if
        // the helper drops the callback's return value.
        const subscribe = vi.fn((_resolve: unknown, reject: (reason: unknown) => void) => reject(new Error("notice failed")));
        const foreignRejection = {};

        // eslint-disable-next-line unicorn/no-thenable -- a thenable that is not this realm's Promise is the case under test
        Object.defineProperty(foreignRejection, "then", { value: subscribe });

        const onFailure = vi.fn(() => foreignRejection as unknown as void);

        vi.stubGlobal("fetch", failThenSave());
        await saveFromUrl("https://api.test/x", "x.csv", undefined, { onFailure });

        expect(onFailure).toHaveBeenCalledOnce();
        expect(subscribe).toHaveBeenCalledOnce();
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
        await vi.waitFor(() => {
            expect(clickedLinks().filter((link) => link.target === "")).toHaveLength(1);
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("does not call onFailure when the file is saved", async () => {
        const onFailure = vi.fn();

        vi.stubGlobal("fetch", answer("a", "text/plain"));
        await saveFromUrl("https://api.test/a", "a.txt", undefined, { onFailure });

        expect(onFailure).not.toHaveBeenCalled();
        expect(clickedLinks()).toHaveLength(1);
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

        it("aborts a body that stops delivering bytes, reports it, and lets the URL be saved again", async () => {
            const onFailure = vi.fn();
            const signals: AbortSignal[] = [];
            const fetchMock = vi
                .fn()
                .mockImplementationOnce(async (_url: string, init: RequestInit) => {
                    signals.push(init.signal as AbortSignal);

                    // One chunk, then silence: the stream neither delivers nor ends, until the fetch is aborted, which
                    // errors a real response body and so rejects its pending read.
                    return streaming(
                        new ReadableStream<Uint8Array>({
                            pull: async (controller) => {
                                init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
                                controller.enqueue(bytes("part"));
                                await new Promise(() => {});
                            },
                        }),
                    );
                })
                .mockImplementationOnce(answer("whole", "text/plain"));

            vi.stubGlobal("fetch", fetchMock);

            const saving = saveFromUrl("https://api.test/stuck", "stuck.txt", undefined, { onFailure });

            await vi.advanceTimersByTimeAsync(STALL_MS - 1);

            expect(signals[0]?.aborted).toBe(false);
            expect(onFailure).not.toHaveBeenCalled();

            await vi.advanceTimersByTimeAsync(1);
            await saving;

            expect(signals[0]?.aborted).toBe(true);
            expect(onFailure).toHaveBeenCalledTimes(1);
            expect(clickedLinks()).toEqual([{ download: "stuck.txt", href: "https://api.test/stuck", target: "_blank" }]);

            // The in-flight entry is released: a second save starts a new request.
            await saveFromUrl("https://api.test/stuck", "stuck.txt", undefined, { onFailure });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(onFailure).toHaveBeenCalledTimes(1);
            expect(clickedLinks()[1]).toEqual({ download: "stuck.txt", href: "blob:https://app.test/1", target: "" });
        });

        it("saves a body that arrives slowly but steadily", async () => {
            const onFailure = vi.fn();
            const chunkEveryMs = STALL_MS - 1000;
            const chunks = 5;
            let signal: AbortSignal | undefined;
            let sent = 0;
            let saved: Blob | undefined;

            vi.stubGlobal(
                "URL",
                Object.assign(URL, {
                    createObjectURL: (blob: Blob) => {
                        saved = blob;

                        return "blob:https://app.test/1";
                    },
                    revokeObjectURL: () => {},
                }),
            );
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
                                controller.enqueue(bytes("abc"));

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
            expect(saved?.size).toBe(3 * chunks);
            expect(saved?.type).toBe("text/plain");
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

    it("forwards its options to the save", async () => {
        // `saveOnClick` returns nothing to await, so the callback itself settles the wait.
        const onFailure = vi.fn();
        const reported = new Promise<void>((resolve) => {
            onFailure.mockImplementation(() => {
                resolve();
            });
        });

        vi.stubGlobal("fetch", answer("", "text/plain", false));
        saveOnClick("https://api.test/a", "a.txt", undefined, { onFailure })(click());
        await reported;

        expect(onFailure).toHaveBeenCalledTimes(1);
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

describe("saveOnClick header deadline", () => {
    it("keeps a null header deadline from the click, so a slow response is not cut off", async () => {
        vi.useFakeTimers();
        const slowClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
        const held: { answer: (response: Response) => void; signal: AbortSignal | null | undefined } = {
            answer: () => {},
            signal: undefined,
        };

        vi.stubGlobal(
            "fetch",
            vi.fn((_url: string, init?: RequestInit) => {
                held.signal = init?.signal;

                return new Promise<Response>((resolve) => {
                    held.answer = resolve;
                });
            }),
        );
        const event = { altKey: false, button: 0, ctrlKey: false, defaultPrevented: false, metaKey: false, preventDefault: () => {}, shiftKey: false };

        saveOnClick("https://api.test/slow-click", "slow.txt", undefined, { headersDeadlineMs: null })(event as unknown as MouseEvent<HTMLAnchorElement>);
        vi.advanceTimersByTime(HEADERS_DEADLINE_MS * 5);

        expect(held.signal?.aborted).toBe(false);
        vi.useRealTimers();
        // Finish the held save, so no request stays pending after the test.
        held.answer(new Response("slow", { headers: { "content-type": "text/plain" } }));

        await vi.waitFor(() => {
            expect(slowClick).toHaveBeenCalledOnce();
        });
        // The click saves the blob under the file's name; a new tab would open the original URL instead.
        const [saved] = slowClick.mock.contexts as HTMLAnchorElement[];

        expect(saved?.download).toBe("slow.txt");
        expect(saved?.target).toBe("");
        slowClick.mockRestore();
    });
});
