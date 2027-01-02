// @vitest-environment jsdom

/**
 * The knowledge base's files read by the document reader: which way a dropped file goes, what a refusal says, and which rows
 * offer Stop and Try again. The counts' words are checked against the real catalogs in the `Pages/Settings/App` stories.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cancelLargeKnowledgeUploads } from "@/features/knowledge/lib/large-upload-session";
import { UploadFailedError } from "@/lib/upload/upload-error";

import KnowledgeBaseSettings from "./knowledge-base-settings";
import { KnowledgeFileAnnouncement } from "./knowledge-file-reading";

const state = vi.hoisted(() => {
    return {
        addFile: vi.fn(),
        collections: [] as { _id: string; isOwner: boolean }[],
        files: [] as { name: string }[],
        finalize: vi.fn(),
        flag: false as boolean | undefined,
        retry: vi.fn(),
        saveVaultFile: vi.fn(),
        stop: vi.fn(),
        toast: vi.fn(),
        toastDismiss: vi.fn(),
        toastError: vi.fn(),
        toastInfo: vi.fn(),
        toastSuccess: vi.fn(),
        upload: vi.fn(),
    };
});

const words = vi.hoisted(() => (strings: TemplateStringsArray | { message: string }, ...values: unknown[]): string => {
    if ("message" in strings) {
        return strings.message;
    }

    return strings.reduce((text, part, index) => text + part + (index < values.length ? String(values[index]) : ""), "");
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: () => null,
        useLingui: () => {
            return { i18n: { locale: "en", number: String }, t: words };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { other: string }) => forms.other.split("#").join(String(count)) };
});
vi.mock("@neore/backend/api", () => {
    return {
        api: {
            knowledge: { collections: { listCollectionFiles: "list" }, uploads: { finalizeKnowledgeUpload: "finalize" } },
            vault: { functions: { saveVaultFile: "vault" } },
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const mutation = (run: (args: unknown) => unknown) => {
        return {
            mutationOptions: () => {
                return { mutationFn: async (args: unknown) => await run(args) };
            },
        };
    };
    const idle = mutation(() => null);

    return {
        useCRPC: () => {
            return {
                knowledge: {
                    collections: {
                        createCollection: idle,
                        deleteCollection: idle,
                        listCollections: {
                            queryOptions: () => {
                                return { queryFn: () => state.collections, queryKey: ["collections"] };
                            },
                        },
                        setFileCollection: idle,
                        updateCollection: idle,
                    },
                    extraction_jobs: {
                        retryKnowledgeFile: mutation((args) => state.retry(args)),
                        stopKnowledgeFile: mutation((args) => state.stop(args)),
                    },
                    functions: {
                        addFile: mutation((args) => state.addFile(args)),
                        listFiles: {
                            queryOptions: () => {
                                return { queryFn: () => state.files, queryKey: ["files"] };
                            },
                        },
                        removeFile: idle,
                    },
                },
            };
        },
        useLunoraActionOptions: (reference: string) => {
            return {
                mutationFn: async (args: unknown) => {
                    if (reference === "finalize") {
                        return await state.finalize(args);
                    }

                    return reference === "vault" ? await state.saveVaultFile(args) : [];
                },
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/features/knowledge/components/collection-picker", () => {
    const CollectionPicker = ({ collections, onScopeChange }: { collections: { _id: string }[]; onScopeChange: (scope: string) => void }) =>
        collections.map(({ _id }) => (
            <button key={_id} onClick={() => onScopeChange(_id)} type="button">
                {_id}
            </button>
        ));

    return { CollectionPicker, MoveToCollection: () => null };
});
vi.mock("@/features/knowledge/components/knowledge-import-actions", () => {
    return { default: () => null };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: (flag: string) => (flag === "knowledgeParserJobs" ? state.flag : false) };
});
vi.mock("@/lib/upload/upload-file", () => {
    return { uploadFile: state.upload };
});
vi.mock("sonner", () => {
    return {
        toast: Object.assign(state.toast, { dismiss: state.toastDismiss, error: state.toastError, info: state.toastInfo, success: state.toastSuccess }),
    };
});

const MEGABYTE = 1024 * 1024;

const STOP_OR_RETRY = /^(?:Stop reading |Try again: )manual\.pdf$/u;
const ANY_READING = /Reading/u;
const SMALL_LIMIT = /max 5MB$/u;

const Providers = ({ children }: { children: ReactNode }) => {
    const [client] = useState(() => new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } }));

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

/** A file that says it weighs `size`, without holding that much. */
const sized = (size: number): File => {
    const file = new File(["%PDF-1.7"], "manual.pdf", { type: "application/pdf" });

    Object.defineProperty(file, "size", { value: size });

    return file;
};

const drop = (...files: File[]) => {
    const view = render(<KnowledgeBaseSettings />, { wrapper: Providers });
    const items = files.map((file) => {
        return { getAsFile: () => file, kind: "file", type: file.type };
    });
    const dataTransfer = { files, items, types: ["Files"] };

    fireEvent.drop(screen.getByText("Drag & drop files here, or click to browse"), { dataTransfer });

    return view;
};

/** A large upload stays under way until the test ends it, with what it was started with; any other is sent at once. */
const heldUpload = () => {
    const held: { end: (ending: "aborted" | "sent") => void; onProgress?: (percent: number) => void; signal?: AbortSignal } = { end: () => {} };

    state.upload.mockImplementation(
        async (_file: File, { onProgress, purpose, signal }: { onProgress: (percent: number) => void; purpose?: string; signal: AbortSignal }) =>
            await new Promise<string>((resolve, reject) => {
                if (purpose !== "knowledge") {
                    resolve("upload_2");

                    return;
                }

                held.end = (ending) => (ending === "sent" ? resolve("upload_1") : reject(new DOMException("The upload was aborted", "AbortError")));
                held.onProgress = onProgress;
                held.signal = signal;
            }),
    );

    return held;
};

interface RowFields {
    documentJob?: boolean;
    error?: string;
    ingestProgress?: ReturnType<typeof progress>;
    status?: string;
}

const row = (name: string, fields: RowFields) => {
    return { _id: name, chunkCount: undefined, mimeType: "application/pdf", name, size: 6 * MEGABYTE, status: "processing", ...fields };
};

const progress = (phase: "clearing" | "indexing" | "reading", fields: { pagesDone?: number; stopped?: boolean } = {}) => {
    return { chunksDone: 0, pagesDone: 1, pagesTotal: 3, phase, ...fields };
};

beforeEach(() => {
    vi.clearAllMocks();
    state.collections = [];
    state.files = [];
    state.flag = false;
    state.upload.mockResolvedValue("upload_1");
    state.saveVaultFile.mockResolvedValue({ fileId: "vault_1", fileSize: 3 * MEGABYTE, fileType: "application/pdf" });
});

// The uploads live outside the component, so one still under way would show in the next test.
afterEach(() => {
    act(() => cancelLargeKnowledgeUploads());
});

describe("a dropped knowledge file", () => {
    it.each([
        [false, 3 * MEGABYTE],
        [true, 3 * MEGABYTE],
        [true, 5 * MEGABYTE],
    ])("goes through the vault (reader flag %s, %i bytes)", async (flag, size) => {
        state.flag = flag;

        drop(sized(size));

        await waitFor(() => expect(state.addFile).toHaveBeenCalledWith(expect.objectContaining({ name: "manual.pdf", vaultFileId: "vault_1" })));
        expect(state.upload.mock.calls[0]?.[1]).toStrictEqual({ contentType: "application/pdf" });
        expect(state.finalize).not.toHaveBeenCalled();
    });

    it("goes to the knowledge upload over 5 MB with the reader flag on", async () => {
        state.flag = true;

        drop(sized(5 * MEGABYTE + 1));

        await waitFor(() => expect(state.finalize).toHaveBeenCalledWith({ collectionId: undefined, filename: "manual.pdf", uploadId: "upload_1" }));
        expect(state.upload.mock.calls[0]?.[1]).toMatchObject({ contentType: "application/pdf", purpose: "knowledge" });
        expect(state.saveVaultFile).not.toHaveBeenCalled();
        expect(state.addFile).not.toHaveBeenCalled();
    });

    it.each([
        [false, 5 * MEGABYTE + 1, "File size too large. Maximum 5MB allowed."],
        [true, 2048 * MEGABYTE + 1, "File size too large. Maximum 2GB allowed."],
        [undefined, 6 * MEGABYTE, "Still checking how large a file can be. Try again in a moment."],
    ])("is refused before any upload when too large (reader flag %s, %i bytes)", async (flag, size, message) => {
        state.flag = flag;

        drop(sized(size));

        await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(message));
        expect(state.upload).not.toHaveBeenCalled();
    });

    it.each([
        [6 * MEGABYTE, `Couldn't add "manual.pdf": your knowledge base has no room for it, or files over 5 MB can't be read right now.`],
        [3 * MEGABYTE, "Failed to upload file. Please try again."],
    ])("says why the create of %i bytes was refused with a 413", async (size, message) => {
        state.flag = true;
        state.upload.mockRejectedValue(new UploadFailedError("too-large", 413));
        vi.spyOn(console, "error").mockImplementation(() => {});

        drop(sized(size));

        await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(message));
        expect(state.finalize).not.toHaveBeenCalled();
    });
});

describe("the size the tab states", () => {
    it.each([
        [false, true, false],
        [true, false, true],
        [undefined, false, false],
    ])("with the reader flag %s", (flag, statesSmall, statesLarge) => {
        state.flag = flag;

        render(<KnowledgeBaseSettings />, { wrapper: Providers });

        expect(screen.queryByText(SMALL_LIMIT) !== null).toBe(statesSmall);
        expect(screen.queryByText("Up to 2GB a file") !== null).toBe(statesLarge);
    });
});

describe("a large upload under way", () => {
    it("shows how far it is", async () => {
        const upload = heldUpload();

        state.flag = true;
        drop(sized(6 * MEGABYTE));

        const bar = await screen.findByRole("progressbar", { name: "Uploading manual.pdf" });

        act(() => upload.onProgress?.(42));

        expect(bar.getAttribute("aria-valuenow")).toBe("42");
        // The page lists it, so no toast does.
        expect(state.toast).not.toHaveBeenCalled();

        await act(async () => upload.end("sent"));

        expect(screen.queryByRole("progressbar")).toBeNull();
    });

    it("does not hold back what is said of a small file beside it", async () => {
        heldUpload();

        state.flag = true;
        drop(sized(6 * MEGABYTE), new File(["notes"], "notes.txt", { type: "text/plain" }));

        await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledExactlyOnceWith(`Added "notes.txt" to knowledge base`));
        expect(screen.getByRole("progressbar", { name: "Uploading manual.pdf" })).toBeTruthy();
    });

    it.each(["aborted", "sent"] as const)("files nothing once cancelled, whether the upload then ends %s", async (ending) => {
        const user = userEvent.setup();
        const upload = heldUpload();

        state.flag = true;
        drop(sized(6 * MEGABYTE));
        await user.click(await screen.findByRole("button", { name: "Cancel upload of manual.pdf" }));

        expect(upload.signal?.aborted).toBe(true);
        expect(screen.queryByRole("progressbar")).toBeNull();

        await act(async () => upload.end(ending));

        expect(state.finalize).not.toHaveBeenCalled();
        expect(state.toastInfo).toHaveBeenCalledExactlyOnceWith("Cancelled the upload of manual.pdf");
        expect(state.toastError).not.toHaveBeenCalled();
        expect(state.toastSuccess).not.toHaveBeenCalled();
    });

    it("goes on when the page closes, shows again when it is opened, and is filed once where it was dropped", async () => {
        const user = userEvent.setup();
        const upload = heldUpload();

        state.flag = true;
        state.collections = [{ _id: "manuals", isOwner: true }];

        const { unmount } = render(<KnowledgeBaseSettings />, { wrapper: Providers });

        await user.click(await screen.findByRole("button", { name: "manuals" }));
        fireEvent.drop(screen.getByText("Drag & drop files here, or click to browse"), {
            dataTransfer: {
                files: [sized(6 * MEGABYTE)],
                items: [{ getAsFile: () => sized(6 * MEGABYTE), kind: "file", type: "application/pdf" }],
                types: ["Files"],
            },
        });
        await screen.findByRole("progressbar");
        unmount();

        expect(upload.signal?.aborted).toBe(false);
        // The toast takes over.
        expect(state.toast).toHaveBeenCalledOnce();

        act(() => upload.onProgress?.(42));
        render(<KnowledgeBaseSettings />, { wrapper: Providers });

        expect(screen.getByRole("progressbar", { name: "Uploading manual.pdf" }).getAttribute("aria-valuenow")).toBe("42");
        expect(screen.getByRole("button", { name: "Cancel upload of manual.pdf" })).toBeTruthy();
        expect(screen.getByText("Uploading...")).toBeTruthy();
        expect(state.toastDismiss).toHaveBeenCalled();

        await act(async () => upload.end("sent"));

        await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledExactlyOnceWith(`Added "manual.pdf" to knowledge base`));
        expect(state.finalize).toHaveBeenCalledExactlyOnceWith({ collectionId: "manuals", filename: "manual.pdf", uploadId: "upload_1" });
    });

    it.each([
        ["files it", undefined, "Added"],
        ["says that filing it failed", new Error("refused"), "Failed"],
    ])("%s with no page open", async (_, refusal, said) => {
        const upload = heldUpload();

        state.flag = true;

        if (refusal) {
            state.finalize.mockRejectedValueOnce(refusal);
            vi.spyOn(console, "error").mockImplementation(() => {});
        }

        const { unmount } = drop(sized(6 * MEGABYTE));

        await screen.findByRole("progressbar");
        unmount();

        await act(async () => upload.end("sent"));

        await waitFor(() => expect(refusal ? state.toastError : state.toastSuccess).toHaveBeenCalledWith(expect.stringContaining(said)));
        expect(state.finalize).toHaveBeenCalledExactlyOnceWith({ collectionId: undefined, filename: "manual.pdf", uploadId: "upload_1" });
    });
});

describe("a knowledge file's row", () => {
    it.each([
        ["is being read", { documentJob: true, ingestProgress: progress("reading") }, "Stop"],
        ["is being indexed", { documentJob: true, ingestProgress: progress("indexing") }, "Stop"],
        ["clears its passages", { documentJob: true, ingestProgress: progress("clearing") }, null],
        ["was stopped", { documentJob: true, ingestProgress: progress("reading", { stopped: true }), status: "failed" }, "Try again"],
        ["failed in the reader", { documentJob: true, status: "failed" }, "Try again"],
        ["failed in the parser", { status: "failed" }, null],
        ["is being parsed", {}, null],
        ["is indexed", { documentJob: true, status: "indexed" }, null],
    ])("that %s offers %o", async (_state, fields, button) => {
        state.files = [row("manual.pdf", fields)];

        render(<KnowledgeBaseSettings />, { wrapper: Providers });

        const item = await screen.findByRole("listitem");
        const offered = within(item)
            .queryAllByRole("button", { name: STOP_OR_RETRY })
            .map((control) => control.textContent);

        expect(offered).toStrictEqual(button ? [button] : []);
    });

    it("says a stopped file was stopped, not the server's error", async () => {
        state.files = [row("manual.pdf", { documentJob: true, error: "Stopped.", ingestProgress: progress("reading", { stopped: true }), status: "failed" })];

        render(<KnowledgeBaseSettings />, { wrapper: Providers });

        const item = await screen.findByRole("listitem");

        expect(within(item).getByText("Stopped")).toBeTruthy();
        expect(within(item).queryByText("Stopped.")).toBeNull();
        expect(within(item).queryByText(ANY_READING)).toBeNull();
    });

    it.each([
        ["Stop reading manual.pdf", { documentJob: true, ingestProgress: progress("reading") }, state.stop],
        ["Try again: manual.pdf", { documentJob: true, status: "failed" }, state.retry],
    ])("runs %s once and keeps the button off until it answers", async (name, fields, call) => {
        const user = userEvent.setup();
        let answer: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            answer = resolve;
        });

        call.mockImplementation(async () => await held);
        state.files = [row("manual.pdf", fields)];
        render(<KnowledgeBaseSettings />, { wrapper: Providers });

        const button = await screen.findByRole("button", { name });

        await user.click(button);
        await user.click(button);

        expect(call).toHaveBeenCalledExactlyOnceWith({ fileId: "manual.pdf" });
        expect(button.getAttribute("aria-disabled")).toBe("true");
        answer();
        await waitFor(() => expect(button.getAttribute("aria-disabled")).not.toBe("true"));
    });

    it.each([
        ["the server's words", new Error("This file is not being read."), "This file is not being read."],
        [
            "the rate limit in the person's language",
            Object.assign(new Error("Rate limit exceeded"), { code: "TOO_MANY_REQUESTS" }),
            "You are adding documents too quickly. Wait a moment and try again.",
        ],
    ])("shows %s when it refuses", async (_words, error, shown) => {
        const user = userEvent.setup();

        state.stop.mockRejectedValue(error);
        state.files = [row("manual.pdf", { documentJob: true, ingestProgress: progress("indexing") })];
        render(<KnowledgeBaseSettings />, { wrapper: Providers });
        await user.click(await screen.findByRole("button", { name: "Stop reading manual.pdf" }));

        await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(shown));
    });
});

describe(KnowledgeFileAnnouncement, () => {
    it("speaks when the step changes, not when the counts do", () => {
        const file = { _id: "a" as never, name: "manual.pdf", status: "processing" };
        const { rerender } = render(<KnowledgeFileAnnouncement file={{ ...file, ingestProgress: progress("reading") }} />);

        expect(screen.getByRole("status").textContent).toBe("");
        rerender(<KnowledgeFileAnnouncement file={{ ...file, ingestProgress: progress("reading", { pagesDone: 2 }) }} />);
        expect(screen.getByRole("status").textContent).toBe("");
        rerender(<KnowledgeFileAnnouncement file={{ ...file, ingestProgress: progress("indexing") }} />);
        expect(screen.getByRole("status").textContent).toBe("Indexing manual.pdf");
        rerender(<KnowledgeFileAnnouncement file={{ ...file, status: "indexed" }} />);
        expect(screen.getByRole("status").textContent).toBe("Finished reading manual.pdf");
    });
});
