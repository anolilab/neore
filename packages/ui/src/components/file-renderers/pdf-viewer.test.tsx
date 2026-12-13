// @vitest-environment jsdom

import { FetchableOriginsProvider } from "@ui/components/file-renderers/fetchable-origins-provider";
import { originsOf } from "@ui/hooks/use-fetchable-origins";
import { rememberPdfUrl } from "@ui/utils/pdf-preview-event";
import type { ReactElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import PdfViewer from "./pdf-viewer";

const ORIGIN = "https://files.example";
const PDF_URL = `${ORIGIN}/report.pdf?sig=1`;

// eslint-disable-next-line no-restricted-syntax -- the unit-test transform does not emit the worker asset
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => {
    return { default: "/pdf.worker.min.mjs" };
});

// eslint-disable-next-line no-restricted-syntax -- a stand-in for react-pdf: the toolbar is under test, not a rendered page
vi.mock("react-pdf", () => {
    return {
        Document: () => null,
        Page: () => null,
        pdfjs: {
            GlobalWorkerOptions: { workerSrc: "" },
            PDFWorker: function pdfWorker() {
                return { destroyed: false };
            },
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- vi.mock is hoisted; no macro transform in this package's vitest
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

// The viewer measures its width with a ResizeObserver; jsdom has none.
vi.stubGlobal(
    "ResizeObserver",
    class {
        public disconnect() {}

        public observe() {}
    },
);

// React only batches updates inside `act` when this flag is set.
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const host = document.createElement("div");

document.body.append(host);

const root = createRoot(host);

const render = (element: ReactElement): void => {
    act(() => root.render(<FetchableOriginsProvider origins={originsOf(ORIGIN)}>{element}</FetchableOriginsProvider>));
};

const saveLink = (): HTMLAnchorElement | null => host.querySelector<HTMLAnchorElement>("a[download]");

const { createObjectURL, revokeObjectURL } = URL;
const { fetch: realFetch } = globalThis;

afterEach(() => {
    act(() => root.render(<></>));
    vi.useRealTimers();
    // Only what the save tests replace: the fetch and the object-URL methods. The module's own global stubs stay.
    vi.stubGlobal("fetch", realFetch);
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    vi.restoreAllMocks();
});

describe("pdf viewer save link", () => {
    it("saves the file under its own name", () => {
        render(<PdfViewer filename="report.pdf" url={PDF_URL} />);

        const link = saveLink();

        expect(link).not.toBeNull();
        expect(link?.getAttribute("download")).toBe("report.pdf");
        expect(link?.getAttribute("href")).toBe(PDF_URL);
        expect(link?.getAttribute("aria-label")).toBe("Download report.pdf");
    });

    it("keeps the link, with a plain name, for a file with no name", () => {
        render(<PdfViewer url={PDF_URL} />);

        const link = host.querySelector<HTMLAnchorElement>("a[href]");

        expect(link?.getAttribute("aria-label")).toBe("Download");
        expect(link?.getAttribute("href")).toBe(PDF_URL);
    });

    it("leaves the link out for a host with its own download action", () => {
        render(<PdfViewer filename="report.pdf" hideSave url={PDF_URL} />);

        expect(host.querySelector("a")).toBeNull();
    });

    it("leaves the link out for a URL the page may not fetch", () => {
        render(<PdfViewer filename="report.pdf" url="https://elsewhere.example/report.pdf" />);

        expect(host.querySelector("a")).toBeNull();
    });

    // The last case: a non-breaking space survives the URL parser, so the raw string resolves same-origin; trimmed, it is external.
    it.each([
        ["an HTML data URL, which would save as an attacker-chosen file", "data:text/html;base64,PGgxPmhpPC9oMT4="],
        ["a raster data URL, which would save as a broken PDF", "data:image/png;base64,iVBORw0KGgo="],
        ["a URL whose trimmed form leaves the page's origin", "\u{A0}https://elsewhere.example/report.pdf"],
    ])("leaves the link out for %s", (_label, url) => {
        render(<PdfViewer filename="report.pdf" url={url} />);

        expect(saveLink()).toBeNull();
    });

    // The positive control for the case above: a non-breaking space leads a same-origin address, so the link is offered, and it
    // goes to the trimmed address. A check that looked only at the raw prop would drop the link and fail here.
    it("offers the link to the trimmed address when a non-breaking space leads a same-origin one", () => {
        render(<PdfViewer filename="report.pdf" url={`\u{A0}${PDF_URL}`} />);

        expect(saveLink()?.getAttribute("href")).toBe(PDF_URL);
    });

    it("saves the link's own href under the file's name when it is clicked", async () => {
        // The click is the save: the fetch goes to the link's href, and the saved file carries the file's name.
        const fetchMock = vi.fn(async () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }));
        const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

        vi.stubGlobal("fetch", fetchMock);
        Object.assign(URL, { createObjectURL: () => "blob:https://files.example/1", revokeObjectURL: () => {} });
        // A leading space: the raw prop differs from the href, so a click that used the prop would fetch the wrong address.
        render(<PdfViewer filename="report.pdf" url={` ${PDF_URL}`} />);

        act(() => {
            saveLink()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        expect(fetchMock).toHaveBeenCalledWith(PDF_URL, expect.anything());
        await vi.waitFor(() => {
            expect((clickSpy.mock.contexts as HTMLAnchorElement[]).map((anchor) => anchor.download)).toEqual(["report.pdf"]);
        });
    });

    it("saves with the newest signed URL of the file when it was re-signed after the viewer opened", async () => {
        // A signed URL expires while the PDF stays open: the save reads the newest one at click time, not the one it rendered with.
        const fetchMock = vi.fn(async () => new Response("%PDF", { headers: { "content-type": "application/pdf" } }));
        const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

        vi.stubGlobal("fetch", fetchMock);
        Object.assign(URL, { createObjectURL: () => "blob:https://files.example/2", revokeObjectURL: () => {} });
        render(<PdfViewer filename="report.pdf" url={PDF_URL} />);
        rememberPdfUrl(`${ORIGIN}/report.pdf?sig=2`);

        act(() => {
            saveLink()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        expect(fetchMock).toHaveBeenCalledWith(`${ORIGIN}/report.pdf?sig=2`, expect.anything());
        // The save clicks only after its fetch resolves, so the click is awaited.
        await vi.waitFor(() => {
            expect((clickSpy.mock.contexts as HTMLAnchorElement[]).map((anchor) => anchor.download)).toEqual(["report.pdf"]);
        });
    });

    it("re-reads the save link's address when a native click or a context menu is about to use it", () => {
        render(<PdfViewer filename="report.pdf" url={PDF_URL} />);
        rememberPdfUrl(`${ORIGIN}/report.pdf?sig=3`);

        act(() => {
            saveLink()?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
        });

        expect(saveLink()?.getAttribute("href")).toBe(`${ORIGIN}/report.pdf?sig=3`);
    });

    it("says the PDF could not be downloaded when the save fails, so an expired link is not saved silently", async () => {
        const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("expired", { status: 403 })),
        );
        render(<PdfViewer filename="report.pdf" url={PDF_URL} />);

        act(() => {
            saveLink()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        await vi.waitFor(() => {
            expect(host.querySelector('[role="alert"]')?.textContent).toBe("The PDF could not be downloaded.");
        });
        expect(clickSpy).toHaveBeenCalled();
    });

    it("saves a data URL from its own bytes, not from another PDF whose remembered address shares its prefix", () => {
        const first = "data:application/pdf;base64,QUFB?part=1";
        const second = "data:application/pdf;base64,QUFB?part=2";

        rememberPdfUrl(first);
        render(<PdfViewer filename="report.pdf" url={second} />);

        expect(saveLink()?.getAttribute("href")).toBe(second);
    });

    it("holds a slow save open past the one-second default, then saves the file under its name", async () => {
        vi.useFakeTimers();
        const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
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
        Object.assign(URL, { createObjectURL: () => "blob:https://files.example/1", revokeObjectURL: () => {} });
        render(<PdfViewer filename="report.pdf" url={PDF_URL} />);

        act(() => {
            saveLink()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        });

        try {
            vi.advanceTimersByTime(2000);

            expect(held.signal?.aborted).toBe(false);
        } finally {
            vi.useRealTimers();
            held.answer(new Response("%PDF", { headers: { "content-type": "application/pdf" } }));
        }

        // The blob path clicks a link to the local copy. The fallback would click a link to the original address instead.
        await vi.waitFor(() => {
            expect((clickSpy.mock.contexts as HTMLAnchorElement[]).map((anchor) => [anchor.download, anchor.href])).toEqual([
                ["report.pdf", "blob:https://files.example/1"],
            ]);
        });
    });

    it("keeps the link for a PDF data URL", () => {
        const pdfData = "data:application/pdf;base64,JVBERi0=";

        render(<PdfViewer filename="report.pdf" url={pdfData} />);

        expect(saveLink()?.getAttribute("href")).toBe(pdfData);
    });
});
