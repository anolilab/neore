// @vitest-environment jsdom

/** A visual or plan gets a pin toggle: it pins the document once, unpins it by its pin, and shows only for the kinds the server accepts. */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPinButton from "./document-pin-button";

type MutationOptions = { name: string; onSuccess?: () => Promise<void> };

const state = vi.hoisted(() => {
    return {
        create: vi.fn(),
        invalidate: vi.fn(),
        isPending: false,
        mutations: {} as Record<string, { onSuccess?: () => Promise<void> } | undefined>,
        pinId: null as string | null | undefined,
        remove: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useMutation: (options: MutationOptions) => {
            state.mutations[options.name] = options;

            return { isPending: state.isPending, mutate: options.name === "createDocumentPin" ? state.create : state.remove };
        },
        useQuery: () => {
            return { data: state.pinId };
        },
        useQueryClient: () => {
            return { invalidateQueries: state.invalidate };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    pins: {
                        functions: {
                            createDocumentPin: {
                                mutationOptions: (options: { onSuccess?: () => Promise<void> }) => {
                                    return { ...options, name: "createDocumentPin" };
                                },
                            },
                            deletePin: {
                                mutationOptions: (options: { onSuccess?: () => Promise<void> }) => {
                                    return { ...options, name: "deletePin" };
                                },
                            },
                            getDocumentPin: {
                                queryKey: (args: { documentId: string; threadId: string }) => ["getDocumentPin", args],
                                queryOptions: () => {
                                    return {};
                                },
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

vi.mock("@/features/chat/components/tooltip-icon-button", () => {
    return {
        default: ({
            children,
            disabled,
            onClick,
            tooltip,
            variant,
            "aria-pressed": ariaPressed,
        }: {
            "aria-pressed"?: boolean;
            children: ReactNode;
            disabled?: boolean;
            onClick?: () => void;
            tooltip: string;
            variant?: string;
        }) => (
            <button aria-pressed={ariaPressed} data-variant={variant} disabled={disabled} onClick={onClick} type="button">
                {children}
                <span>{tooltip}</span>
            </button>
        ),
    };
});

const PIN_LABEL = "Pin this visual or plan";
const UNPIN_LABEL = "Unpin this visual or plan";

const renderButton = (props: Partial<{ documentKind: string; isStreaming: boolean; threadId: string | undefined }> = {}) =>
    render(<DocumentPinButton documentId="d-1" documentKind="design" isStreaming={false} threadId="t-1" {...props} />);

beforeEach(() => {
    state.create.mockClear();
    state.invalidate.mockClear();
    state.remove.mockClear();
    state.isPending = false;
    state.mutations = {};
    state.pinId = null;
});

describe("DocumentPinButton", () => {
    it.each(["design", "image", "text"])("shows the toggle for a %s document", (documentKind) => {
        renderButton({ documentKind });

        expect(screen.getByRole("button", { name: PIN_LABEL })).toBeDefined();
    });

    it.each(["sheet", "code"])("renders nothing for a %s document, which cannot be pinned", (documentKind) => {
        renderButton({ documentKind });

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("renders nothing while the document is still streaming", () => {
        renderButton({ isStreaming: true });

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("renders nothing without a thread", () => {
        renderButton({ threadId: undefined });

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("pins an unpinned document by its id and thread", () => {
        renderButton();

        const button = screen.getByRole("button", { name: PIN_LABEL });

        expect(button.getAttribute("aria-pressed")).toBe("false");

        fireEvent.click(button);

        expect(state.create).toHaveBeenCalledWith({ documentId: "d-1", threadId: "t-1" }, expect.anything());
        expect(state.remove).not.toHaveBeenCalled();
    });

    it("unpins a pinned document by its pin id, and shows it as pressed", () => {
        state.pinId = "p-1";
        renderButton();

        const button = screen.getByRole("button", { name: UNPIN_LABEL });

        expect(button.getAttribute("aria-pressed")).toBe("true");

        fireEvent.click(button);

        expect(state.remove).toHaveBeenCalledWith({ pinId: "p-1", threadId: "t-1" }, expect.anything());
        expect(state.create).not.toHaveBeenCalled();
    });

    it("waits for the lookup before it can be pressed, so a pinned document is not pinned again", () => {
        state.pinId = undefined;
        renderButton();

        const button = screen.getByRole("button", { name: PIN_LABEL });

        expect(button.hasAttribute("disabled")).toBe(true);

        fireEvent.click(button);

        expect(state.create).not.toHaveBeenCalled();
    });

    it("stays disabled while a pin or unpin is in flight", () => {
        state.isPending = true;
        renderButton();

        expect(screen.getByRole("button", { name: PIN_LABEL }).hasAttribute("disabled")).toBe(true);
    });

    it.each(["createDocumentPin", "deletePin"])("reads the document's pin again after %s succeeds", async (name) => {
        renderButton();

        await state.mutations[name]?.onSuccess?.();

        expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ["getDocumentPin", { documentId: "d-1", threadId: "t-1" }] });
    });

    it.each(["createDocumentPin", "deletePin"])("reads the pin of the document %s changed, not the one the canvas moved to meanwhile", async (name) => {
        const { rerender } = renderButton();
        const onSuccess = state.mutations[name]?.onSuccess;

        rerender(<DocumentPinButton documentId="d-2" documentKind="design" isStreaming={false} threadId="t-1" />);
        await onSuccess?.();

        expect(state.invalidate).toHaveBeenCalledTimes(1);
        expect(state.invalidate).toHaveBeenCalledWith({ queryKey: ["getDocumentPin", { documentId: "d-1", threadId: "t-1" }] });
    });

    it("shows a pinned document in the active style, and an unpinned one in the plain style", () => {
        state.pinId = "p-1";
        const { unmount } = renderButton();

        expect(screen.getByRole("button", { name: UNPIN_LABEL }).dataset.variant).toBe("secondary");

        unmount();
        state.pinId = null;
        renderButton();

        expect(screen.getByRole("button", { name: PIN_LABEL }).dataset.variant).toBe("ghost");
    });
});
