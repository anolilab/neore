import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import { AttachmentExtractionNotice } from "./attachment-extraction-notice";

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
        expect((screen.getByRole("button", { name: "Try again to read plan.docx" }) as HTMLButtonElement).disabled).toBe(true);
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
