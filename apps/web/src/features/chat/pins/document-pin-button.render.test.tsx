// @vitest-environment jsdom

/** A visual or plan gets a pin toggle: it pins the document once, unpins it by its pin, and shows only for the kinds the server accepts. */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPinButton from "./document-pin-button";

const state = vi.hoisted(() => {
    return {
        create: vi.fn(),
        pins: [] as { _id: string; documentId?: string; kind?: string }[],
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
        useMutation: (options: { name: string }) => {
            return { isPending: false, mutate: options.name === "createDocumentPin" ? state.create : state.remove };
        },
        useQuery: () => {
            return { data: state.pins };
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
                                mutationOptions: () => {
                                    return { name: "createDocumentPin" };
                                },
                            },
                            deletePin: {
                                mutationOptions: () => {
                                    return { name: "deletePin" };
                                },
                            },
                            getThreadPins: {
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
    state.remove.mockClear();
    state.pins = [];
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
        state.pins = [{ _id: "p-1", documentId: "d-1", kind: "document" }];
        renderButton();

        const button = screen.getByRole("button", { name: UNPIN_LABEL });

        expect(button.getAttribute("aria-pressed")).toBe("true");

        fireEvent.click(button);

        expect(state.remove).toHaveBeenCalledWith({ pinId: "p-1", threadId: "t-1" }, expect.anything());
        expect(state.create).not.toHaveBeenCalled();
    });

    it("does not treat a pin of another document as this one", () => {
        state.pins = [{ _id: "p-2", documentId: "d-9", kind: "document" }];
        renderButton();

        expect(screen.getByRole("button", { name: PIN_LABEL }).getAttribute("aria-pressed")).toBe("false");
    });

    it("shows a pinned document in the active style, and an unpinned one in the plain style", () => {
        state.pins = [{ _id: "p-1", documentId: "d-1", kind: "document" }];
        const { unmount } = renderButton();

        expect(screen.getByRole("button", { name: UNPIN_LABEL }).dataset.variant).toBe("secondary");

        unmount();
        state.pins = [];
        renderButton();

        expect(screen.getByRole("button", { name: PIN_LABEL }).dataset.variant).toBe("ghost");
    });
});
