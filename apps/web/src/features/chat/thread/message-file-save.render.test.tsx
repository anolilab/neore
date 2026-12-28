// @vitest-environment jsdom

/**
 * A PDF and a tool's image in a reply can be saved from the message itself, for the same URL the message renders from.
 * Where that URL is not one to link to (no URL, an unsafe scheme, an origin the page may not fetch), no save control shows.
 */
import { ImageOpenContext } from "@neore/chat-ui/chat/image-open-context";
import MessageContentUI from "@neore/chat-ui/chat/message-content";
import PdfPart from "@neore/chat-ui/chat/pdf-part";
import type { ChatMessage } from "@neore/chat-ui/types";
import { FetchableOriginsProvider } from "@neore/ui/components/file-renderers/fetchable-origins-provider";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other, value }: { other: string; value: number }) => other.replace("#", () => String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string; message?: string }) => descriptor.message ?? descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// The thumbnail renders through pdf.js, which has nothing to draw in jsdom: a button stands in for it.
vi.mock("@neore/ui/components/file-renderers/pdf-thumbnail", () => {
    return { default: ({ filename }: { filename?: string }) => <button type="button">{`Open ${filename ?? "PDF"}`}</button> };
});

vi.mock("@neore/ui/components/file-renderers/pdf-viewer", () => {
    return { default: () => null };
});

const ORIGIN = "https://files.example";
const DOWNLOAD_BUTTON = /^Download/u;
const DOWNLOAD_LINK = /Download/u;
const SCREENSHOT_SRC = /^data:image\/png;base64,/u;
const { saveFromUrl } = vi.hoisted(() => {
    return { saveFromUrl: vi.fn((..._args: unknown[]) => Promise.resolve()) };
});

vi.mock("@neore/ui/utils/save-from-url", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@neore/ui/utils/save-from-url")>()), saveFromUrl };
});

const toolReply = (part: { input?: unknown; output: unknown; type: string }): ChatMessage =>
    ({ id: "m1", parts: [{ state: "output-available", toolCallId: "call-1", ...part }], role: "assistant", status: "success" }) as unknown as ChatMessage;

const screenshot = toolReply({
    input: { url: "https://shop.example/pricing" },
    output: { screenshot: "iVBORw0KGgo=", screenshotFormat: "png", success: true, title: "Pricing", url: "https://shop.example/pricing" },
    type: "tool-browser",
});

const codeRun = toolReply({
    output: { results: [{ format: "png", type: "image", value: "iVBORw0KGgo=" }], success: true },
    type: "tool-codeExecution",
});

afterEach(() => {
    saveFromUrl.mockClear();
});

describe("a PDF in a reply", () => {
    it("saves under its own name from beside the thumbnail, for a URL on an origin the page may fetch", async () => {
        const user = userEvent.setup();

        render(
            <FetchableOriginsProvider origins={[ORIGIN]}>
                <PdfPart filename="report.pdf" url={`${ORIGIN}/report.pdf?sig=1`} />
            </FetchableOriginsProvider>,
        );
        await user.click(await screen.findByRole("button", { name: "Download report.pdf" }));

        expect(saveFromUrl).toHaveBeenCalledWith(`${ORIGIN}/report.pdf?sig=1`, "report.pdf", "document.pdf");
    });

    it.each([
        ["an origin the page may not fetch", "https://elsewhere.example/report.pdf"],
        // eslint-disable-next-line no-script-url -- the scheme under test
        ["a script URL", "javascript:alert(1)"],
        ["an image data URL", "data:image/png;base64,iVBORw0KGgo="],
    ])("has no save control for %s", async (_name, url) => {
        render(
            <FetchableOriginsProvider origins={[ORIGIN]}>
                <PdfPart filename="report.pdf" url={url} />
            </FetchableOriginsProvider>,
        );
        await screen.findByRole("button", { name: "Open report.pdf" });
        await waitFor(() => expect(screen.queryByRole("button", { name: DOWNLOAD_BUTTON })).toBeNull());
    });
});

describe("a tool's image in a reply", () => {
    it("links a browser screenshot's save control to the image it shows", () => {
        render(<MessageContentUI message={screenshot} />);

        const link = screen.getByRole("link", { name: "Download image" });

        expect(link.getAttribute("href")).toMatch(SCREENSHOT_SRC);
        expect(link.getAttribute("download")).toBe("screenshot");
    });

    it("keeps the save link beside the gallery button, not inside it", () => {
        render(
            <ImageOpenContext value={() => undefined}>
                <MessageContentUI message={screenshot} />
            </ImageOpenContext>,
        );

        const link = screen.getByRole("link", { name: "Download image" });

        expect(screen.getByRole("button", { name: "Open Pricing in the image gallery" }).contains(link)).toBe(false);
    });

    it("links a code run's image the same way", () => {
        render(<MessageContentUI message={codeRun} />);

        expect(screen.getByRole("link", { name: "Download image" }).getAttribute("download")).toBe("code-output");
    });

    it("shows an SVG result without a save control, since an SVG opened on its own can run script", () => {
        render(
            <MessageContentUI
                message={toolReply({
                    output: { results: [{ format: "svg+xml", type: "image", value: "PHN2Zy8+" }], success: true },
                    type: "tool-codeExecution",
                })}
            />,
        );

        expect(screen.getByRole("img", { name: "Code output" })).toBeTruthy();
        expect(screen.queryByRole("link", { name: DOWNLOAD_LINK })).toBeNull();
    });

    it("shows no image and no save control for a result with nothing to show (a reader whose stored image is out of reach)", () => {
        render(
            <MessageContentUI message={toolReply({ output: { results: [{ format: "png", type: "image" }], success: true }, type: "tool-codeExecution" })} />,
        );

        expect(screen.queryByRole("link", { name: DOWNLOAD_LINK })).toBeNull();
    });
});
