// @vitest-environment jsdom

/**
 * The Files tab and the viewer, through a fake desktop shell: what each state says, and that a path, a file name, a search or a byte never
 * leaves the components' own state (not the query or mutation cache, the address, storage or analytics).
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SENTINEL = "zq7sentinel";
const ENV_FILE = /\.env/u;
const CONTENT = `CONTENT-${SENTINEL}`;

const answers = vi.hoisted(() => {
    return {
        devices: [] as { _id: string; lastSeenAt?: number }[],
        hostSession: null as { deviceId: string; liveStreamId?: string } | null,
        issueTicket: vi.fn(),
    };
});
// A client that records what is captured, so a path sent as an event is seen, not only a call that sent nothing.
const toasts = vi.hoisted(() => {
    return { showError: vi.fn() };
});
const analytics = vi.hoisted(() => {
    const capture = vi.fn();

    return {
        capture,
        captureException: vi.fn(),
        getPostHog: vi.fn(() => {
            return { capture };
        }),
        useFeatureFlagEnabled: vi.fn(),
        usePostHog: vi.fn(() => {
            return { capture };
        }),
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = (key: string, read: () => unknown) => (args: unknown) =>
        args === skipToken ? { queryFn: skipToken, queryKey: [key, "skip"] } : { queryFn: async () => read(), queryKey: [key, args] };

    return {
        useCRPC: () => {
            return {
                acp: {
                    files: {
                        issueTicket: {
                            mutationOptions: () => {
                                return { mutationFn: async (args: unknown) => await answers.issueTicket(args) };
                            },
                        },
                    },
                    functions: { getHostSession: { queryOptions: options("hostSession", () => answers.hostSession) } },
                },
                devices: { functions: { listDevices: { queryOptions: options("listDevices", () => answers.devices) } } },
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { dismissToast: vi.fn(), showError: toasts.showError, showWarning: vi.fn() };
});

vi.mock("@/lib/analytics/posthog-client", () => analytics);

vi.mock("@/components/error-boundary", () => {
    return { ErrorBoundary: ({ children }: { children: ReactElement }) => children };
});

vi.mock("@/features/canvas/editors/canvas-codemirror-editor", () => {
    return { default: ({ content }: { content: string }) => <pre data-testid="editor">{content}</pre> };
});

vi.mock("@neore/ui/components/file-renderers/pdf-viewer", () => {
    return { default: () => null };
});

const { useChatUIStore } = await import("@/features/chat/core/stores/chat-ui-store");
const { forgetFilesTickets } = await import("./files-client");
const { default: FilesTab } = await import("./files-tab");
const { default: HostFilePanel } = await import("./host-file-panel");

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
// Made with the page's own `Uint8Array`: the bridge takes only bytes of that realm, as the shell's reply is.
const text = (value: string) => Uint8Array.from(new TextEncoder().encode(value));
const entry = (name: string, kind: "dir" | "file", hidden: string | null = null) => {
    return { hidden, kind, name, size: 4 };
};

/** The computer's answers, by operation and path; every call is kept so a test can read what the shell was asked. */
const hostFiles = vi.fn(async (request: { op: string; query?: string; rel?: string }) => {
    if (request.op === "search") {
        return { meta: { paths: [`dir-${SENTINEL}/inner-${SENTINEL}.png`], truncated: false } };
    }

    if (request.op === "list") {
        return {
            meta: {
                entries:
                    request.rel === ""
                        ? [entry(`dir-${SENTINEL}`, "dir"), entry(`file-${SENTINEL}.txt`, "file"), entry(".env", "file", "secret")]
                        : [entry(`inner-${SENTINEL}.png`, "file")],
                truncated: false,
            },
        };
    }

    if (request.op === "save") {
        return request.rel === "huge.iso"
            ? { meta: { kind: "refused", reason: "too_large", size: 1 } }
            : { bytes: text(`${CONTENT} and the rest`), meta: { kind: "whole", size: CONTENT.length + 13, truncated: false } };
    }

    return request.rel?.endsWith(".png") === true
        ? { bytes: PNG, meta: { kind: "image", mime: "image/png", size: PNG.length, truncated: false } }
        : { bytes: text(CONTENT), meta: { kind: "text", size: CONTENT.length, truncated: false } };
});

const installShell = (capabilities = ["host-files"]) => {
    Object.defineProperty(globalThis, "neoreNative", {
        configurable: true,
        value: {
            capabilities,
            hostLocal: { hostFiles },
            notify: async () => undefined,
            onCompose: () => () => undefined,
            takePendingCompose: async () => undefined,
        },
        writable: true,
    });
};

const created: string[] = [];
const revoked: string[] = [];

const mount = (ui: ReactElement) => {
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
    const view = render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);

    return { queryClient, ...view };
};

describe("the Files tab", () => {
    beforeEach(() => {
        forgetFilesTickets();
        hostFiles.mockClear();
        answers.hostSession = { deviceId: "d1" };
        answers.devices = [{ _id: "d1", lastSeenAt: Date.now() }];
        answers.issueTicket.mockReset();
        answers.issueTicket.mockResolvedValue({ expiresAt: Date.now() + 300_000, issued: true, payload: "payload", signature: "signature" });
        useChatUIStore.getState().closeCanvas();
        installShell();
        created.length = 0;
        revoked.length = 0;
        Object.defineProperties(URL, {
            createObjectURL: {
                configurable: true,
                value: (blob: Blob) => {
                    const address = `blob:test/${created.length}-${blob.type}`;

                    created.push(address);

                    return address;
                },
                writable: true,
            },
            revokeObjectURL: {
                configurable: true,
                value: (address: string) => {
                    revoked.push(address);
                },
                writable: true,
            },
        });
    });

    afterEach(() => {
        Reflect.deleteProperty(globalThis, "neoreNative");
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it.each([
        ["not the desktop app", () => Reflect.deleteProperty(globalThis, "neoreNative"), "Open this chat in the desktop app"],
        [
            "the folder's switch off",
            () => answers.issueTicket.mockResolvedValue({ issued: false, reason: "switched_off" }),
            "The files view is off for this folder",
        ],
        [
            "a session that ended",
            () => {
                answers.hostSession = null;
            },
            "This session has ended",
        ],
        [
            "a computer that is offline",
            () => {
                answers.devices = [{ _id: "d1", lastSeenAt: Date.now() - 24 * 3_600_000 }];
            },
            "This computer is offline",
        ],
        [
            "a first-read prompt that was declined",
            () => hostFiles.mockRejectedValueOnce(new Error("Error invoking remote method: you declined showing files of this folder")),
            "Showing files was declined",
        ],
        [
            "a ticket the backend does not give",
            () => answers.issueTicket.mockRejectedValue(new Error("no such procedure")),
            "The computer did not show the files",
        ],
    ])("says why for %s", async (_name, arrange, title) => {
        arrange();
        mount(<FilesTab threadId="t1" />);

        expect(await screen.findByText(title)).toBeTruthy();
        expect(screen.queryByRole("tree")).toBeNull();
    });

    it("asks the backend and the computer for nothing outside the desktop app", async () => {
        Reflect.deleteProperty(globalThis, "neoreNative");
        mount(<FilesTab threadId="t1" />);
        await screen.findByText("Open this chat in the desktop app");

        expect(answers.issueTicket).not.toHaveBeenCalled();
        expect(hostFiles).not.toHaveBeenCalled();
    });

    it("lists the folder, keeps a credential file greyed and unopened, and walks the tree by keyboard", async () => {
        const user = userEvent.setup();

        mount(<FilesTab threadId="t1" />);

        const folder = await screen.findByRole("treeitem", { name: new RegExp(`dir-${SENTINEL}`) });
        const secret = screen.getByRole("treeitem", { name: ENV_FILE });

        expect(secret.getAttribute("aria-disabled")).toBe("true");
        fireEvent.click(secret);
        expect(useChatUIStore.getState().previewFile).toBeNull();

        folder.focus();
        act(() => {
            folder.focus();
        });
        await user.keyboard("{ArrowRight}");
        expect(await screen.findByRole("treeitem", { name: new RegExp(`inner-${SENTINEL}`) })).toBeTruthy();
        expect(folder.getAttribute("aria-expanded")).toBe("true");

        act(() => {
            folder.focus();
        });
        await user.keyboard("{ArrowLeft}");
        await waitFor(() => expect(screen.queryByRole("treeitem", { name: new RegExp(`inner-${SENTINEL}`) })).toBeNull());

        act(() => {
            folder.focus();
        });
        await user.keyboard("f");
        const file = screen.getByRole("treeitem", { name: new RegExp(`file-${SENTINEL}`) });

        await waitFor(() => expect(file.matches(":focus")).toBe(true));

        act(() => {
            file.focus();
        });
        await user.keyboard("{Enter}");
        expect(useChatUIStore.getState().previewFile).toMatchObject({ rel: `file-${SENTINEL}.txt`, threadId: "t1" });
    });

    it("keeps a path, a name, a search and a byte out of every cache, the address, storage and analytics", async () => {
        const pushState = vi.spyOn(globalThis.history, "pushState");
        const replaceState = vi.spyOn(globalThis.history, "replaceState");
        const view = mount(<FilesTab threadId="t1" />);

        fireEvent.click(await screen.findByRole("treeitem", { name: new RegExp(`dir-${SENTINEL}`) }));
        fireEvent.click(await screen.findByRole("treeitem", { name: new RegExp(`inner-${SENTINEL}`) }));

        const image = useChatUIStore.getState().previewFile;

        expect(image).toMatchObject({ rel: `dir-${SENTINEL}/inner-${SENTINEL}.png` });

        view.rerender(
            <QueryClientProvider client={view.queryClient}>
                <FilesTab threadId="t1" />
                <HostFilePanel file={image as never} />
            </QueryClientProvider>,
        );

        await waitFor(() => expect(created).toHaveLength(1));
        expect(created[0]).toBe("blob:test/0-image/png");

        // A text file after it: the image's address is let go of, the text is shown.
        view.rerender(
            <QueryClientProvider client={view.queryClient}>
                <FilesTab threadId="t1" />
                <HostFilePanel file={{ rel: `file-${SENTINEL}.txt`, threadId: "t1" }} />
            </QueryClientProvider>,
        );
        const editor = await screen.findByTestId("editor");

        expect(editor.textContent).toBe(CONTENT);
        expect(revoked).toEqual(["blob:test/0-image/png"]);

        vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });
        fireEvent.change(screen.getByRole("searchbox", { name: "Search files by name" }), { target: { value: `inner-${SENTINEL}` } });
        await act(async () => {
            await vi.advanceTimersByTimeAsync(300);
        });
        vi.useRealTimers();
        expect(await screen.findByRole("list", { name: "Search results" })).toBeTruthy();

        const seen = [
            JSON.stringify(
                view.queryClient
                    .getQueryCache()
                    .getAll()
                    .map((query) => [query.queryKey, query.state.data]),
            ),
            JSON.stringify(
                view.queryClient
                    .getMutationCache()
                    .getAll()
                    .map((mutation) => [mutation.options.mutationKey, mutation.state.variables, mutation.state.data]),
            ),
            JSON.stringify(pushState.mock.calls),
            JSON.stringify(replaceState.mock.calls),
            globalThis.location.href,
            globalThis.document.title,
            JSON.stringify({ ...localStorage }),
            JSON.stringify({ ...sessionStorage }),
            JSON.stringify([analytics.capture.mock.calls, analytics.captureException.mock.calls.map((call) => call.map(String))]),
        ];

        for (const place of seen) {
            expect(place).not.toContain(SENTINEL);
            expect(place).not.toContain("CONTENT-");
        }

        // The backend was asked for a ticket by thread id, and for nothing else.
        expect(answers.issueTicket.mock.calls.every(([args]) => JSON.stringify(args) === JSON.stringify({ threadId: "t1" }))).toBe(true);
    });

    it("keeps the tree and the open file out of PostHog's autocapture and recordings", async () => {
        const view = mount(
            <>
                <FilesTab threadId="t1" />
                <HostFilePanel file={{ rel: `file-${SENTINEL}.txt`, threadId: "t1" }} />
            </>,
        );

        await screen.findByRole("treeitem", { name: new RegExp(`dir-${SENTINEL}`) });
        await screen.findByTestId("editor");

        // eslint-disable-next-line testing-library/no-node-access -- the class is the contract, and no role carries it
        expect([screen.getByRole("tree").closest(".ph-no-capture"), screen.getByRole("heading").closest(".ph-no-capture")].every(Boolean)).toBe(true);
        view.unmount();
    });

    it("reads the folder and the open file once when a turn ends, however many places watch for it", async () => {
        answers.hostSession = { deviceId: "d1", liveStreamId: "stream-1" };

        const view = mount(
            <>
                <FilesTab threadId="t1" />
                <HostFilePanel file={{ rel: `file-${SENTINEL}.txt`, threadId: "t1" }} />
            </>,
        );

        await screen.findByTestId("editor");
        await screen.findByRole("treeitem", { name: new RegExp(`dir-${SENTINEL}`) });

        const reads = () => hostFiles.mock.calls.filter(([request]) => request.op === "read").length;
        const lists = () => hostFiles.mock.calls.filter(([request]) => request.op === "list" && request.rel === "").length;
        const before = { lists: lists(), reads: reads() };

        answers.hostSession = { deviceId: "d1" };
        await act(async () => {
            await view.queryClient.invalidateQueries();
        });

        await waitFor(() => expect(reads()).toBe(before.reads + 1));
        expect(lists()).toBe(before.lists + 1);
    });

    it("saves the whole file under its own name, read again for the copy, and says so when it is too large", async () => {
        const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
        const saved = () => click.mock.contexts.map((link) => (link as HTMLAnchorElement).download);

        installShell(["host-files", "host-files-save"]);

        const file = (rel: string) => <HostFilePanel file={{ rel, threadId: "t1" } as never} />;
        const { unmount } = mount(file("src/a.ts"));

        await userEvent.click(await screen.findByRole("button", { name: "Save a copy" }));

        await waitFor(() => expect(saved()).toEqual(["a.ts"]));
        expect(hostFiles).toHaveBeenCalledWith(expect.objectContaining({ op: "save", rel: "src/a.ts" }));

        unmount();
        mount(file("huge.iso"));
        await userEvent.click(await screen.findByRole("button", { name: "Save a copy" }));

        await waitFor(() => expect(toasts.showError).toHaveBeenCalledWith(expect.stringContaining("too large to save")));
        expect(click).toHaveBeenCalledTimes(1);
    });

    it("says why the computer gave no copy, and offers none of a file it never opens", async () => {
        installShell(["host-files", "host-files-save"]);

        const { unmount } = mount(<HostFilePanel file={{ rel: "src/a.ts", threadId: "t1" } as never} />);

        expect(await screen.findByTestId("editor")).toBeTruthy();
        hostFiles.mockRejectedValueOnce(new Error("Error invoking remote method: you declined showing files of this folder"));
        await userEvent.click(screen.getByRole("button", { name: "Save a copy" }));
        await waitFor(() => expect(toasts.showError).toHaveBeenCalled());

        const { container } = render(toasts.showError.mock.calls.at(-1)?.[0]);

        expect(container.textContent).toContain("Showing files was declined");
        unmount();

        hostFiles.mockResolvedValueOnce({ meta: { kind: "refused", reason: "secret", size: 1 } } as never);
        mount(<HostFilePanel file={{ rel: ".env", threadId: "t1" } as never} />);

        expect(await screen.findByText("This file is kept private")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Save a copy" })).toBeNull();
    });

    it("offers no copy in an app that cannot hand over a whole file", async () => {
        mount(<HostFilePanel file={{ rel: "src/a.ts", threadId: "t1" } as never} />);

        expect(await screen.findByTestId("editor")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Save a copy" })).toBeNull();
    });

    it("lets go of an image's address when the panel closes", async () => {
        const view = mount(<HostFilePanel file={{ rel: `dir-${SENTINEL}/inner-${SENTINEL}.png`, threadId: "t1" }} />);

        await waitFor(() => expect(created).toHaveLength(1));
        view.unmount();

        expect(revoked).toEqual(created);
    });
});
