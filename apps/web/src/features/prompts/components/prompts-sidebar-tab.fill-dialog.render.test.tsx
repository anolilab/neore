// @vitest-environment jsdom

/**
 * A saved prompt names a model and settings. Applying it to the chat waits until its text goes into the
 * composer: cancelling the variables dialog must leave the chat's model and pending settings as they were.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        prompts: [
            {
                _id: "p1",
                content: "Hello {{name}}",
                enabledFeatures: undefined,
                isFavorite: false,
                model: "cf-kimi-k2.5",
                name: "Greeting",
                reasoningEffort: undefined,
            },
        ],
        setComposerText: vi.fn(),
        setPendingSettings: vi.fn(),
        setSelectedModel: vi.fn(),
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

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings[0], plural: String };
});

vi.mock("@neore/backend/api", () => {
    return { api: { prompts: { functions: { getPromptCount: "getPromptCount", getPrompts: "getPrompts" } } } };
});

vi.mock("@tanstack/react-query", () => {
    const actions = new Map<string, () => Promise<unknown>>([
        [
            "getPromptCount",
            async () => {
                return { canCreate: true, count: 1, isPremium: true, limit: null };
            },
        ],
        ["getPrompts", async () => harness.prompts],
    ]);
    const empty = { mutate: () => {}, mutateAsync: async () => {} };

    return {
        useMutation: (options: { kind?: string }) => (options.kind ? { mutateAsync: actions.get(options.kind) } : empty),
        useQuery: () => {
            return { data: undefined };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = new Map<string, { kind: string }>();
    const entry = {
        mutationOptions: () => {
            return {};
        },
        queryOptions: () => {
            return {};
        },
    };

    return {
        useCRPC: () => {
            return {
                prompts: {
                    functions: {
                        createPrompt: entry,
                        deletePrompt: entry,
                        getResolvedVariables: entry,
                        recordPromptUsage: entry,
                        togglePromptFavorite: entry,
                        updatePrompt: entry,
                    },
                },
            };
        },
        useLunoraActionOptions: (kind: string) => {
            if (!options.has(kind)) {
                options.set(kind, { kind });
            }

            return options.get(kind);
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    const hooks = {
        useActiveOrganization: () => {
            return { data: undefined };
        },
        useSession: () => {
            return { data: { user: { id: "u1" } } };
        },
    };

    return {
        useAuth: () => {
            return { hooks };
        },
    };
});

vi.mock("@/features/billing/hooks/use-checkout", () => {
    return {
        default: () => {
            return { upgradeToast: () => {} };
        },
    };
});

vi.mock("@/features/chat/core/stores/chat-ui-store", () => {
    return { useChatUIStore: (select: (state: unknown) => unknown) => select({ setComposerText: harness.setComposerText }) };
});

vi.mock("@/features/chat/core/stores/model-store", () => {
    return {
        useModelStore: (select: (state: unknown) => unknown) =>
            select({ setPendingSettings: harness.setPendingSettings, setSelectedModel: harness.setSelectedModel }),
    };
});

vi.mock("@/features/chat/core/utils/draft-origin", () => {
    return { markComposerDraft: () => {}, noteSavedPrompt: () => {} };
});

// The replacement that runs the retired `cf-kimi-k2.5`.
vi.mock("@/hooks/use-feature-flagged-models", () => {
    const models = [{ filterCapabilities: [], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" }];

    return { default: () => models };
});

// Base UI's scroll viewport needs a real ResizeObserver, which jsdom lacks.
vi.mock("@neore/ui/components/scroll-area", () => {
    return { ScrollArea: ({ children }: { children: React.ReactNode }) => <div>{children}</div> };
});

vi.mock("@/components/delete-confirmation-dialog", () => {
    return { default: () => null };
});

vi.mock("./prompt-form-dialog", () => {
    return { default: () => null };
});

vi.mock("./variable-fill-dialog", () => {
    return {
        default: ({
            onCancel,
            onUse,
            onUseAnyway,
        }: {
            onCancel: () => void;
            onUse: (content: string, values: Record<string, string>) => void;
            onUseAnyway: (content: string) => void;
        }) => (
            <div>
                <button onClick={onCancel} type="button">
                    Cancel fill
                </button>
                <button onClick={() => onUse("Hello Ada", { name: "Ada" })} type="button">
                    Use filled
                </button>
                <button onClick={() => onUseAnyway("Hello {{name}}")} type="button">
                    Use anyway
                </button>
            </div>
        ),
    };
});

const { default: PromptsSidebarTab } = await import("./prompts-sidebar-tab");

const openFillDialog = async (threadId?: string) => {
    const view = render(<PromptsSidebarTab threadId={threadId} />);

    fireEvent.click(await screen.findByText("Greeting"));

    return view;
};

describe("PromptsSidebarTab variables dialog", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("leaves the chat's model and pending settings alone when the dialog is cancelled", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Cancel fill" }));

        expect(harness.setSelectedModel).not.toHaveBeenCalled();
        expect(harness.setPendingSettings).not.toHaveBeenCalled();
        expect(harness.setComposerText).not.toHaveBeenCalled();
    });

    it("applies the prompt's model once the filled text goes into the composer", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Use filled" }));

        expect(harness.setSelectedModel).toHaveBeenCalledWith("cf-kimi-k2.5", undefined);
        expect(harness.setComposerText).toHaveBeenCalledWith("Hello Ada");
    });

    it("applies the prompt's model when it is used with its placeholders", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Use anyway" }));

        expect(harness.setSelectedModel).toHaveBeenCalledWith("cf-kimi-k2.5", undefined);
        expect(harness.setComposerText).toHaveBeenCalledWith("Hello {{name}}");
    });

    it("turns Auto off for a prompt that names only a model, and leaves the draft's other settings", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Use filled" }));

        const update = harness.setPendingSettings.mock.calls[0]?.[0] as (previous: unknown) => unknown;

        expect(update({ autoModel: true, isTempChat: true, reasoningEffort: 50 })).toEqual({ autoModel: false, isTempChat: true, reasoningEffort: 50 });
    });

    it("drops the dialog when the sidebar moves to another chat, so it cannot apply there", async () => {
        const view = await openFillDialog("thread-a");

        expect(await screen.findByRole("button", { name: "Use filled" })).toBeTruthy();

        view.rerender(<PromptsSidebarTab threadId="thread-b" />);

        expect(screen.queryByRole("button", { name: "Use filled" })).toBeNull();
        expect(harness.setSelectedModel).not.toHaveBeenCalled();
    });
});
