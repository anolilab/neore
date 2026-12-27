import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";

import { AttachmentExtractionNotice, AttachmentReadingAnnouncement, AttachmentReadingProgress } from "./attachment-extraction-notice";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const PAGE_WORDING = /page/;

describe("AttachmentExtractionNotice", () => {
    it("says why the document could not be read, under the id the chip describes itself by", () => {
        render(<AttachmentExtractionNotice id="notice" name="plan.docx" reason="scanned" />);

        expect(screen.getByText("This looks like a scan without a text layer, so it could not be read.").id).toBe("notice");
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("offers Try again for a failure that was the reader's, and asks once while it runs", async () => {
        const user = userEvent.setup();
        const retry = vi.fn();
        const { rerender } = render(<AttachmentExtractionNotice id="notice" name="plan.docx" onRetry={retry} reason="timeout" />);

        await user.click(screen.getByRole("button", { name: "Try again to read plan.docx" }));
        expect(retry).toHaveBeenCalledOnce();

        rerender(<AttachmentExtractionNotice id="notice" isRetrying name="plan.docx" onRetry={retry} reason="timeout" />);

        // Still focusable while it runs, so focus is not dropped; the press does nothing.
        const button = screen.getByRole("button", { name: "Try again to read plan.docx" });

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect((button as HTMLButtonElement).disabled).toBe(false);
        await user.click(button);
        expect(retry).toHaveBeenCalledOnce();
    });

    it("is not a live region of its own, since the chip keeps one mounted for it to arrive in", () => {
        const { container } = render(<AttachmentExtractionNotice id="notice" name="plan.docx" onRetry={vi.fn()} reason="cancelled" />);

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- `aria-live` has no role to query by
        expect(container.querySelector("[aria-live], [role='status']")).toBeNull();
    });

    it("hands its Try again button to the chip, so focus can be moved to it", () => {
        const ref = createRef<HTMLButtonElement>();

        render(<AttachmentExtractionNotice id="notice" name="plan.docx" onRetry={vi.fn()} reason="cancelled" retryButtonRef={ref} />);

        expect(ref.current).toBe(screen.getByRole("button", { name: "Try again to read plan.docx" }));
    });

    it("says a stopped read was stopped, in its own words, and offers Try again", async () => {
        const user = userEvent.setup();
        const retry = vi.fn();

        render(<AttachmentExtractionNotice id="notice" name="plan.docx" onRetry={retry} reason="cancelled" />);

        expect(screen.getByText("Reading this document was stopped.")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Try again to read plan.docx" }));
        expect(retry).toHaveBeenCalledOnce();
    });

    it("does not offer Try again when the file itself is the problem", () => {
        render(<AttachmentExtractionNotice id="notice" name="plan.docx" onRetry={vi.fn()} reason="unreadable" />);

        expect(screen.getByText("This document could not be read. It may be damaged or protected.")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("words a failure without a reason (a row from before reasons existed) plainly", () => {
        render(<AttachmentExtractionNotice id="notice" name="plan.docx" reason={undefined} />);

        expect(screen.getByText("This document could not be read.")).toBeTruthy();
    });
});

describe("AttachmentReadingProgress", () => {
    it("says which page of how many is being read, in the locale's numbers", () => {
        render(<AttachmentReadingProgress name="plan.pdf" progress={{ pagesDone: 1200, pagesTotal: 3400 }} />);

        expect(screen.getByText("Reading — page 1,200 of 3,400")).toBeTruthy();
    });

    it("never says a page past the last", () => {
        render(<AttachmentReadingProgress name="plan.pdf" progress={{ pagesDone: 15, pagesTotal: 12 }} />);

        expect(screen.getByText("Reading — page 12 of 12")).toBeTruthy();
    });

    it("keeps the plain wording while the length is not known", () => {
        render(<AttachmentReadingProgress cancellable name="plan.pdf" onStop={vi.fn()} progress={{ pagesDone: 0, pagesTotal: 0 }} />);

        expect(screen.getByText("Reading…")).toBeTruthy();
        expect(screen.queryByText(PAGE_WORDING)).toBeNull();
    });

    it("never says page 0: the plain wording stays until a page has been read", () => {
        render(<AttachmentReadingProgress cancellable name="plan.pdf" onStop={vi.fn()} progress={{ pagesDone: 0, pagesTotal: 12 }} />);

        expect(screen.getByText("Reading…")).toBeTruthy();
        expect(screen.queryByText(PAGE_WORDING)).toBeNull();
    });

    it("shows nothing for a read that has no progress and cannot be stopped", () => {
        const { container } = render(<AttachmentReadingProgress name="plan.pdf" />);

        expect(container.textContent).toBe("");
    });

    it("offers Stop while the job can be stopped, and asks once while it runs", async () => {
        const user = userEvent.setup();
        const stop = vi.fn();
        const { rerender } = render(<AttachmentReadingProgress cancellable name="plan.pdf" onStop={stop} progress={{ pagesDone: 3, pagesTotal: 12 }} />);

        await user.click(screen.getByRole("button", { name: "Stop reading plan.pdf" }));
        expect(stop).toHaveBeenCalledOnce();

        rerender(<AttachmentReadingProgress cancellable isStopping name="plan.pdf" onStop={stop} progress={{ pagesDone: 3, pagesTotal: 12 }} />);

        // Still focusable while the call runs, so a keyboard user keeps their place; the press does nothing.
        const button = screen.getByRole("button", { name: "Stop reading plan.pdf" });

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect((button as HTMLButtonElement).disabled).toBe(false);
        await user.click(button);
        expect(stop).toHaveBeenCalledOnce();
    });

    it("offers no Stop when the job cannot be stopped", () => {
        render(<AttachmentReadingProgress name="plan.pdf" onStop={vi.fn()} progress={{ pagesDone: 3, pagesTotal: 12 }} />);

        expect(screen.getByText("Reading — page 3 of 12")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });
});

describe("AttachmentReadingAnnouncement", () => {
    it("announces by tenths of the document, so a page turning over is not spoken", () => {
        const { container, rerender } = render(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 41, pagesTotal: 100 }} />);

        expect(container.textContent).toBe('Reading "plan.pdf": 40% done');

        rerender(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 49, pagesTotal: 100 }} />);
        expect(container.textContent).toBe('Reading "plan.pdf": 40% done');

        rerender(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 50, pagesTotal: 100 }} />);
        expect(container.textContent).toBe('Reading "plan.pdf": 50% done');
    });

    it("keeps the plain wording without a known length", () => {
        const { container } = render(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 0, pagesTotal: 0 }} />);

        expect(container.textContent).toBe('Reading "plan.pdf"…');
    });

    it("keeps the plain wording below 10%, so there is no 0% done", () => {
        const { container } = render(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 0, pagesTotal: 100 }} />);

        expect(container.textContent).toBe('Reading "plan.pdf"…');

        render(<AttachmentReadingAnnouncement name="a.pdf" progress={{ pagesDone: 9, pagesTotal: 100 }} />);
        expect(screen.getByText('Reading "a.pdf"…')).toBeTruthy();
    });

    it("never says 100% while the text is still being put together: it stops at 90%", () => {
        const { container } = render(<AttachmentReadingAnnouncement name="plan.pdf" progress={{ pagesDone: 100, pagesTotal: 100 }} />);

        expect(container.textContent).toBe('Reading "plan.pdf": 90% done');
    });
});
