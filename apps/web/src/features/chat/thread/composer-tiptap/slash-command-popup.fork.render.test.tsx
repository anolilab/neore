/**
 * `/fork` from the slash menu: listed only while the chat can be forked, runs only from a draft that is nothing but the command,
 * and leaves the draft untouched when the fork is refused.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SlashCommandMatch } from "./extensions/slash-command";
import SlashCommandPopup from "./slash-command-popup";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id }, t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useSession: () => {
                        return { data: { session: { activeOrganizationId: null }, user: { id: "owner" } } };
                    },
                },
            };
        },
    };
});

vi.mock("@/components/model-picker/model-picker-popup-store", () => {
    return {
        useModelPickerPopupActions: () => {
            return { open: vi.fn() };
        },
    };
});

vi.mock("@/features/chat/compaction/use-compact-thread", () => {
    return {
        default: () => {
            return { compact: vi.fn(), isCompacting: false };
        },
    };
});

vi.mock("@/features/chat/context-reset/use-clear-context", () => {
    return {
        default: () => {
            return { clear: vi.fn(async () => true), isClearing: false };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraActionOptions: () => {
            return { mutationFn: async () => [] };
        },
    };
});

const RECT = new DOMRect(0, 400, 600, 0);
const client = new QueryClient();

const matchOf = (overrides: Partial<SlashCommandMatch>): SlashCommandMatch => {
    return { command: undefined, from: 1, query: "", startOffset: 0, text: "/", to: 2, wholeDraft: true, ...overrides };
};

const popup = (
    match: SlashCommandMatch,
    handlers: { onDismiss?: () => void; onFork?: () => Promise<boolean>; onReplace?: () => void; readDraft?: () => string },
) => (
    <QueryClientProvider client={client}>
        <SlashCommandPopup
            currentThreadId="a"
            editorRect={RECT}
            favoriteModelIds={[]}
            match={match}
            models={[]}
            onDismiss={handlers.onDismiss ?? vi.fn()}
            onFork={handlers.onFork}
            onInsert={() => {}}
            onPrepend={() => {}}
            onReplace={handlers.onReplace ?? vi.fn()}
            readDraft={handlers.readDraft ?? (() => "")}
        />
    </QueryClientProvider>
);

beforeEach(() => {
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            public disconnect = vi.fn();

            public observe = vi.fn();

            public unobserve = vi.fn();
        },
    );
});

describe("Fork in the slash menu", () => {
    it("is listed after the other commands when the chat can be forked", () => {
        expect.assertions(2);

        render(popup(matchOf({}), { onFork: vi.fn(async () => true) }));

        expect(screen.getByText("/fork")).toBeTruthy();
        expect(screen.getByText("Fork this chat from its last reply into a new chat")).toBeTruthy();
    });

    it("is not listed when the chat cannot be forked (no finished reply, a streaming reply, not the owner)", () => {
        expect.assertions(2);

        render(popup(matchOf({}), {}));

        expect(screen.getByText("/clear")).toBeTruthy();
        expect(screen.queryByText("/fork")).toBeNull();
    });

    it("offers no menu for a typed /fork that cannot run, so Enter reaches the composer, which says why", () => {
        expect.assertions(1);

        render(popup(matchOf({ command: "fork", text: "/fork" }), {}));

        expect(screen.queryByText("/fork")).toBeNull();
    });

    it("offers no menu for /fork with text after it", () => {
        expect.assertions(1);

        render(
            popup(matchOf({ command: "fork", query: "try another way", text: "/fork try another way" }), {
                onFork: vi.fn(async () => true),
            }),
        );

        expect(screen.queryByText("/fork")).toBeNull();
    });

    it("forks from a draft that is the command, then removes it", async () => {
        expect.assertions(4);

        const onFork = vi.fn(async () => true);
        const onReplace = vi.fn();
        const onDismiss = vi.fn();
        const typed = matchOf({ command: "fork", text: "/fork", to: 6 });

        render(popup(typed, { onDismiss, onFork, onReplace, readDraft: () => "/fork" }));

        fireEvent.click(screen.getByText("/fork"));
        await act(async () => {
            await Promise.resolve();
        });

        expect(onFork).toHaveBeenCalledOnce();
        expect(onReplace).toHaveBeenCalledWith(1, 6, "");
        expect(onDismiss).toHaveBeenCalledOnce();
        expect(onReplace).toHaveBeenCalledOnce();
    });

    it("keeps the command in the draft when the fork is refused", async () => {
        expect.assertions(3);

        const onFork = vi.fn(async () => false);
        const onReplace = vi.fn();
        const onDismiss = vi.fn();

        render(popup(matchOf({ command: "fork", text: "/fork", to: 6 }), { onDismiss, onFork, onReplace, readDraft: () => "/fork" }));

        fireEvent.click(screen.getByText("/fork"));
        await act(async () => {
            await Promise.resolve();
        });

        expect(onFork).toHaveBeenCalledOnce();
        expect(onReplace).not.toHaveBeenCalled();
        expect(onDismiss).not.toHaveBeenCalled();
    });

    it("never runs from a slash text typed beside other words", async () => {
        expect.assertions(2);

        const onFork = vi.fn(async () => true);
        const onReplace = vi.fn();

        render(popup(matchOf({ wholeDraft: false }), { onFork, onReplace }));

        fireEvent.click(screen.getByText("/fork"));
        await act(async () => {
            await Promise.resolve();
        });

        expect(onFork).not.toHaveBeenCalled();
        expect(onReplace).not.toHaveBeenCalled();
    });

    it("leaves a draft edited while the fork was out", async () => {
        expect.assertions(2);

        const onFork = vi.fn(async () => true);
        const onReplace = vi.fn();
        const onDismiss = vi.fn();

        render(popup(matchOf({ command: "fork", text: "/fork", to: 6 }), { onDismiss, onFork, onReplace, readDraft: () => "/fork and more" }));

        fireEvent.click(screen.getByText("/fork"));
        await act(async () => {
            await Promise.resolve();
        });

        expect(onReplace).not.toHaveBeenCalled();
        expect(onDismiss).not.toHaveBeenCalled();
    });
});
