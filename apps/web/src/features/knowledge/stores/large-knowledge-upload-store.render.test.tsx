/** The toast that lists the large knowledge uploads while no page does, in sonner's own toaster. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast, Toaster } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cancelLargeKnowledgeUploads } from "@/features/knowledge/lib/large-upload-session";

import { sendLargeKnowledgeUpload, showUploadsInPage } from "./large-knowledge-upload-store";

const uploads = vi.hoisted(() => {
    return { finish: [] as (() => void)[], onProgress: undefined as ((percent: number) => void) | undefined, signals: [] as AbortSignal[] };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { i18n: { number: String }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/lib/upload/upload-file", () => {
    return {
        uploadFile: async (_file: File, { onProgress, signal }: { onProgress: (percent: number) => void; signal: AbortSignal }) => {
            uploads.onProgress = onProgress;
            uploads.signals.push(signal);

            return await new Promise<string>((resolve, reject) => {
                uploads.finish.push(() => resolve("upload_1"));
                signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
            });
        },
    };
});

const send = (name: string) => {
    let sent!: Promise<boolean>;

    act(() => {
        sent = sendLargeKnowledgeUpload(new File(["%PDF"], name), { cancelledMessage: `Cancelled the upload of ${name}`, finalize: async () => {} });
    });

    return sent;
};

afterEach(() => {
    act(() => {
        cancelLargeKnowledgeUploads();
        // sonner's toasts outlast a test's toaster.
        toast.dismiss();
    });
    uploads.finish = [];
    uploads.signals = [];
});

describe("the toast of the large knowledge uploads", () => {
    it("lists them with a Cancel that ends the upload", async () => {
        const user = userEvent.setup();

        render(<Toaster />);

        const first = send("a.pdf");

        void send("b.pdf");

        expect(await screen.findByText("Uploading to your knowledge base")).toBeTruthy();
        expect(await screen.findByRole("progressbar", { name: "Uploading b.pdf" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Cancel upload of a.pdf" }));

        await expect(first).resolves.toBe(false);
        expect(uploads.signals.map((signal) => signal.aborted)).toStrictEqual([true, false]);
        expect(screen.queryByRole("progressbar", { name: "Uploading a.pdf" })).toBeNull();
        expect(screen.getByRole("progressbar", { name: "Uploading b.pdf" })).toBeTruthy();
        expect(await screen.findByText("Cancelled the upload of a.pdf")).toBeTruthy();
    });

    it("can be closed, which ends no upload, and stays closed as the upload goes on", async () => {
        const user = userEvent.setup();

        render(<Toaster closeButton />);
        void send("a.pdf");

        await screen.findByRole("progressbar");

        await user.click(screen.getByRole("button", { name: "Close toast" }));

        await vi.waitFor(() => {
            expect(screen.queryByRole("progressbar")).toBeNull();
        });
        act(() => uploads.onProgress?.(50));

        expect(screen.queryByRole("progressbar")).toBeNull();
        expect(uploads.signals.map((signal) => signal.aborted)).toStrictEqual([false]);
    });

    it("stays closed when one of two uploads ends", async () => {
        const user = userEvent.setup();

        render(<Toaster closeButton />);

        const first = send("a.pdf");

        void send("b.pdf");
        await screen.findByRole("progressbar", { name: "Uploading b.pdf" });
        await user.click(screen.getByRole("button", { name: "Close toast" }));
        await vi.waitFor(() => {
            expect(screen.queryByRole("progressbar")).toBeNull();
        });

        await act(async () => uploads.finish[0]?.());
        await expect(first).resolves.toBe(true);
        // The toaster draws in the order it is given: once this one shows, one published before it would too.
        act(() => {
            toast.info("later");
        });
        await screen.findByText("later");

        expect(screen.queryByRole("progressbar")).toBeNull();
    });

    it("stays away while a page lists them, and goes with the last upload", async () => {
        render(<Toaster />);

        let release!: () => void;

        act(() => {
            release = showUploadsInPage();
        });
        void send("a.pdf");

        expect(screen.queryByText("Uploading to your knowledge base")).toBeNull();

        act(() => release());

        expect(await screen.findByRole("progressbar", { name: "Uploading a.pdf" })).toBeTruthy();

        act(() => cancelLargeKnowledgeUploads());

        await vi.waitFor(() => {
            expect(screen.queryByRole("progressbar")).toBeNull();
        });
    });
});
