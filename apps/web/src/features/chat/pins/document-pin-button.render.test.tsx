// @vitest-environment jsdom

/** A visual or plan gets a pin toggle: it pins the document once, unpins it by its pin, and shows only for the kinds the server accepts. */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPinButton from "./document-pin-button";

type MutationOptions = { name: string; onSuccess?: (result?: string) => void };

const state = vi.hoisted(() => {
    return {
        create: vi.fn(),
        setQueryData: vi.fn(),
        isPending: false,
        mutations: {} as Record<string, { onSuccess?: (result?: string) => void } | undefined>,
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
            return { setQueryData: state.setQueryData };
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
                                mutationOptions: (options: { onSuccess?: (result?: string) => void }) => {
                                    return { ...options, name: "createDocumentPin" };
                                },
                            },
                            deletePin: {
                                mutationOptions: (options: { onSuccess?: (result?: string) => void }) => {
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
    state.setQueryData.mockClear();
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

    it("puts the created pin into the lookup, so the button reads it at once", () => {
        renderButton();

        state.mutations.createDocumentPin?.onSuccess?.("p-9");

        expect(state.setQueryData).toHaveBeenCalledWith(["getDocumentPin", { documentId: "d-1", threadId: "t-1" }], "p-9");
    });

    it("clears the pin from the lookup once it is deleted", () => {
        renderButton();

        state.mutations.deletePin?.onSuccess?.();

        expect(state.setQueryData).toHaveBeenCalledWith(["getDocumentPin", { documentId: "d-1", threadId: "t-1" }], null);
    });

    it.each(["createDocumentPin", "deletePin"])("writes the pin of the document %s changed, not the one the canvas moved to meanwhile", (name) => {
        const { rerender } = renderButton();
        const onSuccess = state.mutations[name]?.onSuccess;

        rerender(<DocumentPinButton documentId="d-2" documentKind="design" isStreaming={false} threadId="t-1" />);
        onSuccess?.("p-9");

        expect(state.setQueryData).toHaveBeenCalledTimes(1);
        expect(state.setQueryData.mock.calls[0]?.[0]).toEqual(["getDocumentPin", { documentId: "d-1", threadId: "t-1" }]);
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
