/**
 * The "/" menu's prompts and skills: loaded when the composer is warm, so "/prompt" and "/skill" open with them. A load
 * that failed is tried again when the menu opens, only for what failed, and offline it fails at once instead of waiting
 * for the network to come back. Both follow the active organization, so a switch loads them again for the new one.
 */
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SlashCommandMatch } from "./extensions/slash-command";
import SlashCommandPopup from "./slash-command-popup";

const harness = vi.hoisted(() => {
    return { calls: { prompts: 0, skills: 0 }, organizationId: null as null | string, skillsFail: false, skillsGate: undefined as Promise<void> | undefined };
});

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
                        return { data: { session: { activeOrganizationId: harness.organizationId }, user: { id: "owner" } } };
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
            return { clear: vi.fn(), isClearing: false };
        },
    };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { api } = await import("@neore/backend/api");
    const prompts = {
        mutationFn: async () => {
            harness.calls.prompts += 1;

            return [{ _id: "p1", content: "PROMPT-CONTENT", name: "Saved prompt" }];
        },
    };
    const skills = {
        mutationFn: async () => {
            harness.calls.skills += 1;
            await harness.skillsGate;

            if (harness.skillsFail) {
                throw new Error("unavailable");
            }

            return harness.organizationId === null
                ? [{ _id: "s1", description: "Reviews code", name: "Code review", slug: "review" }]
                : [{ _id: "s2", description: "Writes release notes", name: "Release notes", slug: "release" }];
        },
    };

    return {
        useLunoraActionOptions: (reference: unknown) => (reference === api.skills.functions.getSkills ? skills : prompts),
    };
});

const RECT = new DOMRect(0, 400, 600, 0);

const promptMatch: SlashCommandMatch = { command: "prompt", from: 1, query: "", startOffset: 0, text: "/prompt ", to: 9, wholeDraft: true };
const skillMatch: SlashCommandMatch = { command: "skill", from: 1, query: "", startOffset: 0, text: "/skill ", to: 8, wholeDraft: true };

interface Edits {
    onInsert: (from: number, to: number, text: string) => void;
    onPrepend: (text: string) => void;
    onReplace: (from: number, to: number, text: string) => void;
}

const NO_EDITS: Edits = { onInsert: () => {}, onPrepend: () => {}, onReplace: () => {} };

const popup = (client: QueryClient, match: SlashCommandMatch | null, warm: boolean, edits: Edits = NO_EDITS) => (
    <QueryClientProvider client={client}>
        <SlashCommandPopup
            currentThreadId="a"
            editorRect={RECT}
            favoriteModelIds={[]}
            match={match}
            models={[]}
            onDismiss={() => {}}
            {...edits}
            readDraft={() => ""}
            warm={warm}
        />
    </QueryClientProvider>
);

beforeEach(() => {
    harness.calls = { prompts: 0, skills: 0 };
    harness.organizationId = null;
    harness.skillsFail = false;
    harness.skillsGate = undefined;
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

afterEach(() => {
    onlineManager.setOnline(true);
});

describe("SlashCommandPopup prompts and skills", () => {
    it("tries a failed warm load again when the menu opens, for what failed only", async () => {
        expect.hasAssertions();

        const client = new QueryClient();

        harness.skillsFail = true;

        const view = render(popup(client, null, true));

        await waitFor(() => {
            expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });
        });

        harness.skillsFail = false;
        view.rerender(popup(client, skillMatch, true));

        expect(await screen.findByText("Code review")).toBeTruthy();
        expect(harness.calls).toStrictEqual({ prompts: 1, skills: 2 });
    });

    it("shows the prompts as soon as they load, while the skills are still loading", async () => {
        expect.hasAssertions();

        let releaseSkills = (): void => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        harness.skillsGate = new Promise((resolve) => {
            releaseSkills = resolve;
        });

        const client = new QueryClient();

        render(popup(client, promptMatch, true));

        expect(await screen.findByText("Saved prompt")).toBeTruthy();
        expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });

        await act(async () => {
            releaseSkills();
        });
    });

    it("does not load again once both have loaded", async () => {
        expect.hasAssertions();

        const client = new QueryClient();
        const view = render(popup(client, null, true));

        await waitFor(() => {
            expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });
        });

        view.rerender(popup(client, skillMatch, true));
        await screen.findByText("Code review");
        view.rerender(popup(client, null, true));
        view.rerender(popup(client, skillMatch, true));

        expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });
    });

    it("drops what it loaded when the active organization changes, and loads the new one's", async () => {
        expect.hasAssertions();

        const client = new QueryClient();
        const view = render(popup(client, null, true));

        await waitFor(() => {
            expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });
        });

        harness.organizationId = "org-b";
        view.rerender(popup(client, skillMatch, true));

        expect(await screen.findByText("Release notes")).toBeTruthy();
        expect(screen.queryByText("Code review")).toBeNull();
        expect(harness.calls).toStrictEqual({ prompts: 2, skills: 2 });
    });

    it.each([
        ["a saved prompt", promptMatch, "Saved prompt", 9, "PROMPT-CONTENT"],
        ["a skill", skillMatch, "Code review", 8, "/review "],
    ])("hands %s to the editor as the app's text, not the person's", async (_name, match, label, to, text) => {
        const edits = { onInsert: vi.fn(), onPrepend: vi.fn(), onReplace: vi.fn() };

        render(popup(new QueryClient(), match, true, edits));
        await userEvent.click(await screen.findByText(label));

        expect(edits.onInsert.mock.calls).toEqual([[1, to, text]]);
        expect(edits.onReplace).not.toHaveBeenCalled();
    });

    it("lists the skills a $ names by prefix, and puts a pick from mid-draft at the start, where a skill runs", async () => {
        const user = userEvent.setup();

        expect.hasAssertions();

        const client = new QueryClient();
        const edits = { onInsert: vi.fn(), onPrepend: vi.fn(), onReplace: vi.fn() };
        // "check this $co": the words before it stay.
        const midDraft: SlashCommandMatch = { command: "skill", from: 12, query: "co", startOffset: 11, text: "$co", to: 15, trigger: "$", wholeDraft: false };
        const view = render(popup(client, midDraft, true, edits));

        await user.click(await screen.findByText("Code review"));

        expect(edits.onReplace).toHaveBeenCalledWith(12, 15, "");
        expect(edits.onPrepend).toHaveBeenCalledWith("/review ");

        // The description says "Reviews code": it is not what `$` searches.
        view.rerender(popup(client, { ...midDraft, query: "reviews" }, true, edits));

        expect(screen.queryByText("Code review")).toBeNull();
    });

    it("runs the load while offline instead of holding it for reconnect", async () => {
        expect.hasAssertions();

        const client = new QueryClient();

        act(() => {
            onlineManager.setOnline(false);
        });
        render(popup(client, null, true));

        await waitFor(() => {
            expect(harness.calls).toStrictEqual({ prompts: 1, skills: 1 });
        });
    });
});
