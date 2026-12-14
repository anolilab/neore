// @vitest-environment jsdom

/**
 * The prompts sidebar's add, clear, pagination, copy and more-actions controls
 * are icons only, and its search box has only a placeholder. Each needs a name.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    const listOfThirteen = () =>
        Array.from(
            { length: 13 },
            (_, index) =>
                ({
                    _id: `p${index}`,
                    content: "body",
                    isFavorite: index === 0,
                    name: `Prompt ${String(index).padStart(2, "0")}`,
                }) as Record<string, unknown>,
        );
    const state = { models: [] as { filterCapabilities: string[]; id: string; name: string }[], prompts: listOfThirteen() };
    const noop = async () => {};
    const actions = new Map<string, () => Promise<unknown>>([
        [
            "getPromptCount",
            async () => {
                return { canCreate: true, count: state.prompts.length, isPremium: true, limit: null };
            },
        ],
        ["getPrompts", async () => state.prompts],
    ]);

    return { actions, listOfThirteen, noop, setComposerText: vi.fn(), setPendingSettings: vi.fn(), setSelectedModel: vi.fn(), state };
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
    return { api: { prompts: { functions: { getPrompts: "getPrompts", getPromptCount: "getPromptCount" } } } };
});

vi.mock("@tanstack/react-query", () => {
    const empty = { mutate: () => {}, mutateAsync: async () => {} };

    return {
        useMutation: (options: { kind?: string }) => (options.kind ? { mutateAsync: harness.actions.get(options.kind) } : empty),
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

// The replacement that runs the retired `cf-kimi-k2.5`, with the one feature the saved prompt below asks for.
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => harness.state.models };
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

const COPY_PROMPT = /^Copy Prompt \d+ to clipboard$/;
const PROMPT_ACTIONS = /^More actions for Prompt \d+$/;

describe("PromptsSidebarTab", () => {
    it("names the add button, the search box and the pagination buttons", async () => {
        render(<PromptsSidebarTab />);

        expect(await screen.findByRole("button", { name: "Add prompt" })).toBeTruthy();
        expect(screen.getByRole("textbox", { name: "Search prompts" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Previous page" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Next page" })).toBeTruthy();
        expect(screen.getAllByRole("button", { name: COPY_PROMPT }).length).toBeGreaterThan(0);
        expect(screen.getAllByRole("button", { name: PROMPT_ACTIONS }).length).toBeGreaterThan(0);
    });

    it("names the clear button once there is a query", async () => {
        render(<PromptsSidebarTab />);

        fireEvent.change(await screen.findByRole("textbox", { name: "Search prompts" }), { target: { value: "Prompt" } });

        expect(screen.getByRole("button", { name: "Clear search" })).toBeTruthy();
    });
});

describe("PromptsSidebarTab variables dialog", () => {
    // A saved prompt on the retired model, with variables to fill and settings of its own.
    const greeting = {
        _id: "g1",
        content: "Hello {{name}}",
        enabledFeatures: ["web_search"],
        isFavorite: false,
        model: "cf-kimi-k2.5",
        name: "Greeting",
        reasoningEffort: 2,
    };
    // What a new chat holds before a prompt is applied: distinct from anything the prompt sets.
    const draft = { autoModel: true, enabledFeatures: ["code"], isTempChat: true, reasoningEffort: 4 };

    const openFillDialog = async (prompt: Record<string, unknown> = greeting, threadId?: string) => {
        harness.state.prompts = [prompt];

        const view = render(<PromptsSidebarTab threadId={threadId} />);

        fireEvent.click(await screen.findByText("Greeting"));

        return view;
    };

    const appliedTo = (previous: unknown) => (harness.setPendingSettings.mock.calls[0]?.[0] as (previous: unknown) => unknown)(previous);

    beforeEach(() => {
        harness.state.prompts = harness.listOfThirteen();
        // The replacement that runs the retired `cf-kimi-k2.5`, with the one feature the saved prompt asks for.
        harness.state.models = [{ filterCapabilities: ["web_search"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" }];
        vi.clearAllMocks();
    });

    it("leaves the chat's model and pending settings alone while the dialog is open and when it is cancelled", async () => {
        await openFillDialog();

        expect(harness.setSelectedModel).not.toHaveBeenCalled();
        expect(harness.setPendingSettings).not.toHaveBeenCalled();

        fireEvent.click(await screen.findByRole("button", { name: "Cancel fill" }));

        expect(harness.setSelectedModel).not.toHaveBeenCalled();
        expect(harness.setPendingSettings).not.toHaveBeenCalled();
        expect(harness.setComposerText).not.toHaveBeenCalled();
    });

    it("applies the prompt's model and settings once the filled text goes into the composer", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Use filled" }));

        expect(harness.setSelectedModel).toHaveBeenCalledWith("cf-kimi-k2.5", undefined);
        expect(harness.setComposerText).toHaveBeenCalledWith("Hello Ada");
        expect(appliedTo(draft)).toEqual({ autoModel: false, enabledFeatures: ["web_search"], isTempChat: true, reasoningEffort: 2 });
    });

    it("applies the prompt's model and settings when it is used with its placeholders", async () => {
        await openFillDialog();
        fireEvent.click(await screen.findByRole("button", { name: "Use anyway" }));

        expect(harness.setSelectedModel).toHaveBeenCalledWith("cf-kimi-k2.5", undefined);
        expect(harness.setComposerText).toHaveBeenCalledWith("Hello {{name}}");
        expect(appliedTo(draft)).toMatchObject({ autoModel: false, reasoningEffort: 2 });
    });

    it("turns Auto off for a prompt that names only a model, and leaves the draft's other settings", async () => {
        await openFillDialog({ ...greeting, enabledFeatures: undefined, reasoningEffort: undefined });
        fireEvent.click(await screen.findByRole("button", { name: "Use filled" }));

        expect(appliedTo(draft)).toEqual({ ...draft, autoModel: false });
    });

    it("drops the dialog when the sidebar moves to another chat, and does not bring it back on returning to the first", async () => {
        const view = await openFillDialog(greeting, "thread-a");

        expect(await screen.findByRole("button", { name: "Use filled" })).toBeTruthy();

        view.rerender(<PromptsSidebarTab threadId="thread-b" />);

        expect(screen.queryByRole("button", { name: "Use filled" })).toBeNull();

        view.rerender(<PromptsSidebarTab threadId="thread-a" />);

        expect(screen.queryByRole("button", { name: "Use filled" })).toBeNull();
        expect(harness.setSelectedModel).not.toHaveBeenCalled();
        expect(harness.setPendingSettings).not.toHaveBeenCalled();
    });

    it.each([
        ["Use filled", "Hello Ada"],
        ["Use anyway", "Hello {{name}}"],
    ])(
        "checks the prompt against the models available when %s is pressed, keeps the dialog for a retry, and applies once the model is back",
        async (button, text) => {
            const view = await openFillDialog();
            const { models } = harness.state;

            harness.state.models = [];
            view.rerender(<PromptsSidebarTab />);
            fireEvent.click(await screen.findByRole("button", { name: button }));

            expect(harness.setSelectedModel).not.toHaveBeenCalled();
            expect(harness.setPendingSettings).not.toHaveBeenCalled();
            expect(harness.setComposerText).not.toHaveBeenCalled();
            expect(screen.getByRole("button", { name: button })).toBeTruthy();

            harness.state.models = models;
            view.rerender(<PromptsSidebarTab />);
            fireEvent.click(screen.getByRole("button", { name: button }));

            expect(harness.setSelectedModel).toHaveBeenCalledWith("cf-kimi-k2.5", undefined);
            expect(harness.setComposerText).toHaveBeenCalledWith(text);
        },
    );
});
