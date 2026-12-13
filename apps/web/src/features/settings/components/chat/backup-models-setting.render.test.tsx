/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what these tests assert */
import type { GatewayModel } from "@neore/ai/models";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BackupModelsSetting } from "./default-models-settings";

const state = vi.hoisted(() => {
    return {
        accessFailed: false,
        accessRead: true,
        catalog: [] as GatewayModel[],
        catalogFailed: false,
        catalogLoaded: true,
        conflict: false,
        excluded: new Set<string>(),
        hold: false,
        /** Components showing the settings, told when a save changes them (as the cache's subscribers are). */
        listeners: new Set<() => void>(),
        lastPatch: undefined as unknown,
        release: () => undefined as void,
        preferencesFailed: false,
        preferencesRead: true,
        refetchAccess: vi.fn(),
        refetchCatalog: vi.fn(),
        refetchPreferences: vi.fn(),
        refuse: false,
        /** When set, the stored list is shown in place of the rollback: the re-read lands before the refusal is handled. */
        reread: undefined as undefined | { backupModels?: string[] },
        rerender: (() => undefined) as () => void,
        settings: {} as undefined | { backupModels?: string[] },
        /** How many saves were sent. */
        updates: 0,
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@tanstack/react-query", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@tanstack/react-query")>()),
        useQuery: (options: { query?: string }) => {
            if (options.query === "preferences") {
                return {
                    data: state.preferencesRead ? { canRunPaidModels: true } : undefined,
                    isError: state.preferencesFailed,
                    refetch: state.refetchPreferences,
                };
            }

            if (options.query === "access") {
                return {
                    data: state.accessRead ? { canRunPaidModels: true } : undefined,
                    isError: state.accessFailed,
                    refetch: state.refetchAccess,
                };
            }

            return { data: undefined };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        getAIUserPreferences: {
                            queryOptions: () => {
                                return { query: "preferences" };
                            },
                        },
                        getPaidModelAccess: {
                            queryOptions: () => {
                                return { query: "access" };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});

// The whole catalog, before feature flags hide any of it.
vi.mock("@/hooks/use-gateway-models", () => {
    return {
        useGatewayModels: () => state.catalog,
        useGatewayModelsLoaded: () => state.catalogLoaded,
        // Settled is loaded or failed; a catalog that is neither is still loading.
        useGatewayModelsSettled: () => state.catalogLoaded || state.catalogFailed,
        useRefetchGatewayModels: () => state.refetchCatalog,
    };
});

vi.mock("@/hooks/use-model-filter-rules", () => {
    return { useFilteredModels: (models: GatewayModel[]) => models.filter((model) => !state.excluded.has(model.id)) };
});

const notify = () => {
    for (const listener of state.listeners) {
        listener();
    }
};

// A save applies at once, as the optimistic cache update does; a refused one is rolled back before it rejects. Focus
// moves in an effect once the save has settled, which can run after `userEvent` has returned (its last step is a timer
// a loaded runner can run first), so the tests wait for focus rather than read it at once.
vi.mock("@/features/auth/hooks/use-user-settings", async () => {
    const { useSyncExternalStore } = await import("react");

    return {
        useUpdateUserSettings: () => {
            return {
                updateLatest: async (build: (current: typeof state.settings) => typeof state.settings) => {
                    const before = state.settings;

                    state.updates += 1;
                    state.lastPatch = build(state.settings);
                    state.settings = { ...state.settings, ...(state.lastPatch as typeof state.settings) };
                    notify();

                    if (state.hold) {
                        await new Promise<void>((resolve) => {
                            state.release = resolve;
                        });
                    }

                    if (state.refuse) {
                        state.settings = state.reread ?? before;
                        notify();

                        // The stored list changed in another tab: the re-read (the test swaps `state.settings`) follows the refusal.
                        throw Object.assign(new Error("refused"), state.conflict ? { code: "CONFLICT" } : {});
                    }
                },
            };
        },
        useUserSettings: () => {
            return {
                data: useSyncExternalStore(
                    (listener) => {
                        state.listeners.add(listener);

                        return () => state.listeners.delete(listener);
                    },
                    () => state.settings,
                ),
            };
        },
    };
});

const model = (id: string, name: string): GatewayModel => ({ enabled: true, id, mode: "text", name, provider: "openai" }) as GatewayModel;

const MODELS = [model("openai/first", "First"), model("openai/second", "Second"), model("openai/third", "Third")];

/** Shows the setting with `offered` as the picker's list: the catalog less what a feature flag hides. */
const show = (offered: GatewayModel[] = MODELS) => {
    const view = render(<BackupModelsSetting models={offered} providersWithKey={new Set()} />);

    state.rerender = () => view.rerender(<BackupModelsSetting models={offered} providersWithKey={new Set()} />);
};

beforeEach(() => {
    state.accessFailed = false;
    state.accessRead = true;
    state.catalog = MODELS;
    state.catalogFailed = false;
    state.catalogLoaded = true;
    state.conflict = false;
    state.hold = false;
    state.lastPatch = undefined;
    state.updates = 0;
    state.preferencesFailed = false;
    state.preferencesRead = true;
    state.refetchAccess = vi.fn();
    state.refetchCatalog = vi.fn();
    state.refetchPreferences = vi.fn();
    state.refuse = false;
    state.reread = undefined;
    state.excluded = new Set();
    state.settings = {};
    // The select positions its popup with a ResizeObserver, which jsdom lacks.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("BackupModelsSetting", () => {
    it("marks a saved backup the user's model filters exclude as unavailable", () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.excluded = new Set(["openai/second"]);
        show();

        const [first, second] = screen.getAllByRole("listitem");

        expect(first?.textContent).not.toContain("Unavailable");
        expect(second?.textContent).toContain("Unavailable");
    });

    it("names a saved retired backup by the model that now runs it, and still removes the saved id", async () => {
        // `cf-kimi-k2.5` is a second name of `cf-qwen3.8-27b`, which the list offers.
        const live = model("cf-qwen3.8-27b", "Qwen3.8 27B");

        state.catalog = [...MODELS, live];
        state.settings = { backupModels: ["cf-kimi-k2.5", "openai/first"] };
        show([...MODELS, live]);

        const [retired] = screen.getAllByRole("listitem");

        expect(retired?.textContent).toContain("Qwen3.8 27B");
        expect(retired?.textContent).not.toContain("cf-kimi-k2.5");
        expect(retired?.textContent).not.toContain("Unavailable");

        await userEvent.click(screen.getByRole("button", { name: "Remove Qwen3.8 27B" }));

        await waitFor(() => expect(state.settings?.backupModels).toEqual(["openai/first"]));
    });

    it("does not offer the model a saved retired backup already stands for", async () => {
        const live = model("cf-qwen3.8-27b", "Qwen3.8 27B");

        state.catalog = [...MODELS, live];
        state.settings = { backupModels: ["cf-kimi-k2.5"] };
        show([...MODELS, live]);

        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));

        expect(await screen.findByRole("option", { name: "First" })).toBeTruthy();
        expect(screen.queryByRole("option", { name: "Qwen3.8 27B" })).toBeNull();
    });

    it("tells two saved ids of one model apart by the saved id, and acts on the one pressed", async () => {
        const live = model("cf-qwen3.8-27b", "Qwen3.8 27B");

        state.catalog = [...MODELS, live];
        state.settings = { backupModels: ["cf-kimi-k2.5", "cf-qwen3.8-27b"] };
        show([...MODELS, live]);

        const [retired, current] = screen.getAllByRole("listitem");

        expect(retired?.textContent).toContain("Qwen3.8 27B (cf-kimi-k2.5)");
        expect(current?.textContent).not.toContain("(");

        await userEvent.click(screen.getByRole("button", { name: "Remove Qwen3.8 27B (cf-kimi-k2.5)" }));

        await waitFor(() => expect(state.settings?.backupModels).toEqual(["cf-qwen3.8-27b"]));
    });

    it("cannot be edited until the settings load, so an early add cannot replace the saved list", () => {
        state.settings = undefined;
        show();

        const picker = screen.getByRole("combobox", { name: "Add a backup model" });

        expect(picker.hasAttribute("disabled") || picker.dataset.disabled !== undefined).toBe(true);
    });

    it("does not mark a saved backup a feature flag hides from the picker as unavailable", () => {
        state.settings = { backupModels: ["openai/second"] };
        show([MODELS[0]!, MODELS[2]!]);

        const [entry] = screen.getAllByRole("listitem");

        expect(entry?.textContent).toContain("Second");
        expect(entry?.textContent).not.toContain("Unavailable");
    });

    it("moves focus to the new entry when adding it fills the list and the add picker goes", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        show();

        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        expect(state.settings.backupModels).toEqual(["openai/first", "openai/second", "openai/third"]);
        expect(screen.queryByRole("combobox")).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove Third" })));
    });

    it("marks nothing unavailable before the catalog has been read", () => {
        state.settings = { backupModels: ["openai/first"] };
        state.catalog = [];
        state.catalogLoaded = false;
        show();

        const [entry] = screen.getAllByRole("listitem");

        expect(entry?.textContent).not.toContain("Unavailable");
        expect(screen.getByRole("button", { name: "Remove openai/first" })).toBeDefined();
    });

    it("moves focus back to the add picker when an add that filled the list is refused", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        show();

        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        expect(state.settings.backupModels).toEqual(["openai/first", "openai/second"]);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add another backup model" })));
    });

    it("marks nothing unavailable while the user's filters cannot be read", () => {
        state.settings = { backupModels: ["openai/first"] };
        state.excluded = new Set(["openai/first"]);
        state.preferencesRead = false;
        show();

        const [entry] = screen.getAllByRole("listitem");

        expect(entry?.textContent).not.toContain("Unavailable");
    });

    it("cannot be edited while a save runs, so a later edit is never built on a value that may be refused", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second", "openai/third"] };
        state.hold = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        expect(screen.getByRole("button", { name: "Remove Second" }).hasAttribute("disabled")).toBe(true);
        expect(screen.getByRole("button", { name: "Move Third up" }).hasAttribute("disabled")).toBe(true);

        state.release();
        await waitFor(() => expect(screen.getByRole("button", { name: "Remove Second" }).hasAttribute("disabled")).toBe(false));
    });

    it("keeps focus on the moved backup, on its other arrow when the one used is now disabled", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second", "openai/third"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Move Third up" }));

        expect(state.settings.backupModels).toEqual(["openai/first", "openai/third", "openai/second"]);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Third up" })));

        await userEvent.click(screen.getByRole("button", { name: "Move Third up" }));

        expect(state.settings.backupModels).toEqual(["openai/third", "openai/first", "openai/second"]);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Third down" })));
    });

    it("puts focus back on the arrow used when a move that disabled it is refused", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Move Second up" }));

        expect(state.settings.backupModels).toEqual(["openai/first", "openai/second"]);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Move Second up" })));
    });

    it("does not offer a model the user's filters exclude, which the save would refuse", async () => {
        state.excluded = new Set(["openai/second"]);
        show();

        await userEvent.click(screen.getByRole("combobox", { name: "Add a backup model" }));

        expect(await screen.findByRole("option", { name: "First" })).toBeDefined();
        expect(screen.queryByRole("option", { name: "Second" })).toBeNull();
    });

    it("offers nothing to add until the user's filters are read", () => {
        state.preferencesRead = false;
        show();

        const picker = screen.getByRole("combobox", { name: "Add a backup model" });

        expect(picker.hasAttribute("disabled") || picker.dataset.disabled !== undefined).toBe(true);
    });

    it("moves focus to the section when the only backup is removed and nothing can be added", async () => {
        state.settings = { backupModels: ["openai/first"] };
        state.excluded = new Set(MODELS.map((m) => m.id));
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "Backup models" })));
    });

    it("moves focus to the add picker when a re-read after a conflict removes the entry whose button had focus", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        state.conflict = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        // The refusal put the old list back and focus on the control used; the stored list has not arrived yet.
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove First" })));

        state.settings = { backupModels: ["openai/second"] };
        state.rerender();

        expect(screen.queryByRole("button", { name: "Remove First" })).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add another backup model" })));
    });

    it("moves focus to the section when a re-read after a conflict leaves nothing to add", async () => {
        state.settings = { backupModels: ["openai/first"] };
        state.excluded = new Set(MODELS.map((m) => m.id));
        state.refuse = true;
        state.conflict = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        state.settings = { backupModels: [] };
        state.rerender();

        expect(screen.queryByRole("button", { name: "Remove First" })).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "Backup models" })));
    });

    it("moves focus to the add picker when the stored list arrives before the conflict is handled and lacks the entry", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        state.conflict = true;
        state.reread = { backupModels: ["openai/second"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        await waitFor(() => expect(screen.getByRole("combobox", { name: "Add another backup model" }).hasAttribute("disabled")).toBe(false));
        expect(screen.queryByRole("button", { name: "Remove First" })).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add another backup model" })));
    });

    it("leaves focus alone when a re-read changes the list and focus was elsewhere", () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        show();

        const outside = document.createElement("button");

        document.body.appendChild(outside);
        outside.focus();

        state.settings = { backupModels: ["openai/second"] };
        state.rerender();

        expect(document.activeElement).toBe(outside);
        outside.remove();
    });

    it("sends the list an edit was built on, so the server can refuse it when another tab changed the list", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        expect(state.lastPatch).toEqual({ backupModels: ["openai/second"], backupModelsBase: ["openai/first", "openai/second"] });
    });

    it("moves focus to the next backup's remove button when one is removed", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second", "openai/third"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        expect(state.settings.backupModels).toEqual(["openai/second", "openai/third"]);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove Second" })));
    });

    it("moves focus to the previous backup's remove button when the last is removed", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove Second" }));

        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove First" })));
    });

    it("moves focus to the add picker when the only backup is removed", async () => {
        state.settings = { backupModels: ["openai/first"] };
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        expect(screen.queryAllByRole("listitem")).toHaveLength(0);
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add a backup model" })));
    });

    it("says the models to add could not be loaded when the user's filters fail to read, and retries them", async () => {
        state.settings = { backupModels: ["openai/first"] };
        state.preferencesRead = false;
        state.preferencesFailed = true;
        show();

        expect(screen.getByRole("alert").textContent).toContain("Couldn't load the models you can add.");
        expect(screen.queryByRole("combobox")).toBeNull();
        // The saved list stays editable.
        expect(screen.getByRole("button", { name: "Remove First" }).hasAttribute("disabled")).toBe(false);

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.refetchPreferences).toHaveBeenCalledTimes(1);
        expect(state.refetchCatalog).not.toHaveBeenCalled();
    });

    it("moves focus to the add picker when a retry succeeds and the button that had focus goes", async () => {
        state.preferencesRead = false;
        state.preferencesFailed = true;
        state.refetchPreferences = vi.fn(() => {
            state.preferencesFailed = false;
            state.preferencesRead = true;
            state.rerender();
        });
        show();

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(screen.queryByRole("alert")).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("combobox", { name: "Add a backup model" })));
    });

    it("says the models to add could not be loaded when the catalog fails to read, and retries it", async () => {
        state.catalog = [];
        state.catalogLoaded = false;
        state.catalogFailed = true;
        show();

        expect(screen.getByRole("alert").textContent).toContain("Couldn't load the models you can add.");
        expect(screen.queryByRole("combobox")).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.refetchCatalog).toHaveBeenCalledTimes(1);
        expect(state.refetchPreferences).not.toHaveBeenCalled();
    });

    it("still says the catalog could not be loaded, and retries it, when the list is full", async () => {
        state.settings = { backupModels: MODELS.map((m) => m.id) };
        state.catalog = [];
        state.catalogLoaded = false;
        state.catalogFailed = true;
        show();

        expect(screen.getByRole("alert").textContent).toContain("Couldn't load the model list.");
        expect(screen.queryByRole("combobox")).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.refetchCatalog).toHaveBeenCalledTimes(1);
    });

    it("keeps the empty picker, with no error, while the catalog is still loading", () => {
        state.catalog = [];
        state.catalogLoaded = false;
        show();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("combobox", { name: "Add a backup model" })).toBeDefined();
    });

    it("labels the empty picker as loading while the catalog or the filters are being read", () => {
        state.catalog = [];
        state.catalogLoaded = false;
        state.preferencesRead = false;
        show();

        expect(screen.getByRole("combobox", { name: "Add a backup model" }).textContent).toContain("Loading models…");
        expect(screen.queryByText("No models available")).toBeNull();
    });

    it("keeps the picker disabled and labelled as loading while the catalog is read, even if it already lists models", () => {
        state.catalogLoaded = false;
        show();

        const picker = screen.getByRole("combobox", { name: "Add a backup model" });

        expect(picker.textContent).toContain("Loading models…");
        expect(picker.hasAttribute("disabled") || picker.dataset.disabled !== undefined).toBe(true);
    });

    it("labels the empty picker as having no models once both reads are in and nothing qualifies", () => {
        state.excluded = new Set(MODELS.map((m) => m.id));
        show();

        expect(screen.getByRole("combobox", { name: "Add a backup model" }).textContent).toContain("No models available");
        expect(screen.queryByText("Loading models…")).toBeNull();
    });

    it("labels the picker as loading while the plan answer is pending, since paid models would be missing", () => {
        state.accessRead = false;
        show();

        const picker = screen.getByRole("combobox", { name: "Add a backup model" });

        expect(picker.textContent).toContain("Loading models…");
        expect(picker.hasAttribute("disabled") || picker.dataset.disabled !== undefined).toBe(true);
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("says the models to add could not be loaded when the plan answer fails to read, and retries only that read", async () => {
        state.accessRead = false;
        state.accessFailed = true;
        show();

        expect(screen.getByRole("alert").textContent).toContain("Couldn't load the models you can add.");
        expect(screen.queryByRole("combobox")).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.refetchAccess).toHaveBeenCalledTimes(1);
        expect(state.refetchPreferences).not.toHaveBeenCalled();
        expect(state.refetchCatalog).not.toHaveBeenCalled();
    });

    it("saves a model picked while a save runs once that save has settled", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.hold = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Move Second up" }));

        expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("true");

        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        // Held: the pick has not been sent, and has not been dropped.
        expect(state.lastPatch).toEqual({ backupModels: ["openai/second", "openai/first"], backupModelsBase: ["openai/first", "openai/second"] });

        // The first save settles; the queued one is sent then, on the list the first left.
        state.hold = false;
        state.release();

        await waitFor(() => expect(state.settings?.backupModels).toEqual(["openai/second", "openai/first", "openai/third"]));
        expect(state.lastPatch).toEqual({
            backupModels: ["openai/second", "openai/first", "openai/third"],
            backupModelsBase: ["openai/second", "openai/first"],
        });

        // The add filled the list: once its save has settled, focus is on the new entry.
        const remove = await screen.findByRole("button", { name: "Remove Third" });

        await waitFor(() => expect(document.activeElement).toBe(remove));
        expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("false");
    });

    it("does not save a queued pick the list holds by the time the save settles", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.hold = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove Second" }));
        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        // Another tab adds the same model while the save is held.
        state.settings = { backupModels: ["openai/first", "openai/third"] };
        state.rerender();
        state.hold = false;
        state.release();

        await waitFor(() => expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("false"));
        expect(state.lastPatch).toEqual({ backupModels: ["openai/first"], backupModelsBase: ["openai/first", "openai/second"] });
        expect(state.settings?.backupModels).toEqual(["openai/first", "openai/third"]);
    });

    it("does not save a queued pick once the list has filled by the time the save settles", async () => {
        const fourth = model("openai/fourth", "Fourth");

        state.catalog = [...MODELS, fourth];
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.hold = true;
        show([...MODELS, fourth]);

        await userEvent.click(screen.getByRole("button", { name: "Move Second up" }));
        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Fourth" }));

        // Another tab fills the list while the save is held.
        state.settings = { backupModels: ["openai/second", "openai/first", "openai/third"] };
        state.rerender();
        state.hold = false;
        state.release();

        await waitFor(() => expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("false"));
        expect(state.lastPatch).toEqual({ backupModels: ["openai/second", "openai/first"], backupModelsBase: ["openai/first", "openai/second"] });
        expect(state.settings?.backupModels).toEqual(["openai/second", "openai/first", "openai/third"]);
    });

    it("drops a model picked during a save that another tab made conflict, instead of sending it on the old list", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.hold = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));
        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        expect(state.updates).toBe(1);

        // The held save is refused with a conflict.
        state.refuse = true;
        state.conflict = true;
        state.hold = false;
        state.release();

        const notice = await screen.findByRole("status");

        await waitFor(() => expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("false"));

        expect(notice.textContent).toBe("Your backup models were changed in another tab. The saved list is shown again.");
        expect(screen.getAllByRole("status")).toHaveLength(1);
        expect(state.updates).toBe(1);
        expect(state.settings?.backupModels).toEqual(["openai/first", "openai/second"]);
    });

    it("explains a conflict at the list until the next edit starts", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        state.conflict = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        const notice = await screen.findByRole("status");

        expect(notice.textContent).toBe("Your backup models were changed in another tab. The saved list is shown again.");

        state.refuse = false;
        await userEvent.click(screen.getByRole("button", { name: "Remove Second" }));

        expect(screen.queryByRole("status")).toBeNull();
    });

    it("says at the list that a save failed for another reason, until the next edit starts", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.refuse = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));

        const notice = await screen.findByRole("status");

        expect(notice.textContent).toBe("Failed to update backup models");
        expect(state.settings?.backupModels).toEqual(["openai/first", "openai/second"]);

        state.refuse = false;
        await userEvent.click(screen.getByRole("button", { name: "Remove Second" }));

        expect(screen.queryByRole("status")).toBeNull();
    });

    it("drops a model picked during a save that was refused for another reason, instead of sending it later", async () => {
        state.settings = { backupModels: ["openai/first", "openai/second"] };
        state.hold = true;
        show();

        await userEvent.click(screen.getByRole("button", { name: "Remove First" }));
        await userEvent.click(screen.getByRole("combobox", { name: "Add another backup model" }));
        await userEvent.click(await screen.findByRole("option", { name: "Third" }));

        expect(state.updates).toBe(1);

        // The held save is refused, but not with a conflict (for example the signed-in account changed).
        state.refuse = true;
        state.hold = false;
        state.release();

        const notice = await screen.findByRole("status");

        await waitFor(() => expect(screen.getByRole("group", { name: "Backup models" }).getAttribute("aria-busy")).toBe("false"));

        expect(notice.textContent).toBe("Failed to update backup models");
        expect(state.updates).toBe(1);
        expect(state.settings?.backupModels).toEqual(["openai/first", "openai/second"]);
    });
});
