/**
 * The project's "servers and apps" choice: "every server" until the person ticks their own list, saved as it changes by server key (never a
 * name), offering only what a run could use, and honest about a refused save. The backend calls are mocked; what the form asks of them is what is
 * asserted.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ProjectToolsOption from "./project-tools-option";

const DOCS = "mcp=https%3A%2F%2Fdocs.example%2Fmcp";
const GMAIL = "connector=gmail";
const SHARED_NOTE = /Shares its address with another of your servers/u;

const harness = vi.hoisted(() => {
    return {
        /** A second saved server at the address of "Docs". */
        duplicate: false,
        /** The choice cannot be read. */
        failLoad: false,
        /** While set, a read of the choice waits for it: the refetch after a save is still on its way. */
        gate: null as Promise<void> | null,
        reads: 0,
        saved: [] as unknown[],
        saveError: undefined as unknown,
        stored: null as string[] | null,
        toasts: [] as string[],
    };
});

// Unit tests do not compile the Lingui macros: a template is its text.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return {
        toast: {
            error: (message: string) => {
                harness.toasts.push(message);
            },
        },
    };
});

vi.mock("@/features/settings/components/chat/bot-tool-selection", () => {
    return {
        useToolCatalog: () => {
            return {
                builtIns: [],
                servers: [
                    { key: DOCS, name: "Docs" },
                    ...(harness.duplicate ? [{ key: DOCS, name: "Docs copy" }] : []),
                    { key: GMAIL, name: "Gmail" },
                    { disconnected: true, key: "connector=slack", name: "Slack" },
                    { key: "device=laptop", name: "Laptop" },
                ],
                serversState: "ready",
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const get = {
        queryKey: (args: unknown) => ["getProjectToolChoice", args],
        queryOptions: (args: unknown) => {
            return {
                queryFn: async () => {
                    harness.reads += 1;

                    if (harness.failLoad) {
                        throw new Error("unavailable");
                    }

                    await harness.gate;

                    return harness.stored;
                },
                queryKey: ["getProjectToolChoice", args],
            };
        },
    };
    const set = {
        mutationOptions: (options?: object) => {
            return {
                ...options,
                mutationFn: async (args: unknown) => {
                    if (harness.saveError !== undefined) {
                        throw harness.saveError;
                    }

                    harness.saved.push(args);
                    harness.stored = (args as { serverKeys: string[] | null }).serverKeys;

                    return null;
                },
            };
        },
    };

    return {
        useCRPC: () => {
            return { projects: { tool_choice: { getProjectToolChoice: get, setProjectToolChoice: set } } };
        },
    };
});

beforeEach(() => {
    harness.duplicate = false;
    harness.failLoad = false;
    harness.gate = null;
    harness.reads = 0;
    harness.saved = [];
    harness.saveError = undefined;
    harness.stored = null;
    harness.toasts = [];
});

const mount = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })}>
            <ProjectToolsOption projectId="p1" />
        </QueryClientProvider>,
    );

describe("the project's servers and apps", () => {
    it("is every server until a list is chosen, with no list shown", async () => {
        mount();

        const every = await screen.findByRole("radio", { name: "Every server and app, including ones I add later" });

        await vi.waitFor(() => expect(every.getAttribute("aria-checked")).toBe("true"));
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("starts a list with everything offered ticked, and never offers a computer or a disconnected app", async () => {
        mount();

        const only = await screen.findByRole("radio", { name: "Only the ones I tick below" });

        await vi.waitFor(() => expect(Object.hasOwn(only.dataset, "disabled")).toBe(false));
        await userEvent.setup().click(only);

        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", serverKeys: [DOCS, GMAIL] }]));
        const boxes = await screen.findAllByRole("checkbox");

        expect(boxes.map((box) => box.getAttribute("aria-checked"))).toEqual(["true", "true"]);
        expect(screen.queryByText("Slack")).toBeNull();
        expect(screen.queryByText("Laptop")).toBeNull();
    });

    it("saves the list by key as a server is unticked, and an empty list is kept as none", async () => {
        harness.stored = [DOCS, GMAIL];
        mount();

        const docs = await screen.findByRole("checkbox", { name: "Docs" });

        await vi.waitFor(() => expect(docs.getAttribute("aria-checked")).toBe("true"));
        await userEvent.setup().click(docs);
        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", serverKeys: [GMAIL] }]));

        await userEvent.setup().click(await screen.findByRole("checkbox", { name: "Gmail" }));
        await vi.waitFor(() => expect(harness.saved.at(-1)).toEqual({ projectId: "p1", serverKeys: [] }));
    });

    it("goes back to every server with a null choice", async () => {
        harness.stored = [DOCS];
        mount();

        const every = await screen.findByRole("radio", { name: "Every server and app, including ones I add later" });

        await vi.waitFor(() => expect(Object.hasOwn(every.dataset, "disabled")).toBe(false));
        await userEvent.setup().click(every);

        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", serverKeys: null }]));
    });

    it("says so when the save was refused for the cap, and when it failed otherwise", async () => {
        harness.stored = [DOCS];
        mount();

        const gmail = await screen.findByRole("checkbox", { name: "Gmail" });

        await vi.waitFor(() => expect(Object.hasOwn(gmail.dataset, "disabled")).toBe(false));
        harness.saveError = Object.assign(new Error("x"), { data: { code: "PROJECT_TOOL_CHOICE_FULL" } });
        await userEvent.setup().click(gmail);
        await vi.waitFor(() => expect(harness.toasts).toEqual(["Too many projects have a choice. Reset it in one first."]));
        // The box shows what is stored, not what was asked.
        await vi.waitFor(() => expect(gmail.getAttribute("aria-checked")).toBe("false"));

        harness.saveError = new Error("boom");
        await userEvent.setup().click(gmail);
        await vi.waitFor(() => expect(harness.toasts.at(-1)).toBe("The change was not saved. Try again."));
    });

    it("lists two servers at one address, neither choosable, and starts a list without them", async () => {
        harness.duplicate = true;
        mount();

        const only = await screen.findByRole("radio", { name: "Only the ones I tick below" });

        await vi.waitFor(() => expect(Object.hasOwn(only.dataset, "disabled")).toBe(false));
        await userEvent.setup().click(only);

        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", serverKeys: [GMAIL] }]));

        const docs = await screen.findByRole("checkbox", { name: "Docs" });
        const copy = await screen.findByRole("checkbox", { name: "Docs copy" });

        for (const box of [docs, copy]) {
            expect(box.getAttribute("aria-checked")).toBe("false");
            expect(Object.hasOwn(box.dataset, "disabled")).toBe(true);
        }

        expect(screen.getAllByText(SHARED_NOTE)).toHaveLength(2);

        const gmail = await screen.findByRole("checkbox", { name: "Gmail" });

        expect(gmail.getAttribute("aria-checked")).toBe("true");
    });

    it("says so when the choice cannot be read, offers a retry, and never shows the default as the saved choice", async () => {
        harness.failLoad = true;
        harness.stored = [];
        mount();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("could not be loaded");
        expect(screen.queryByRole("radio")).toBeNull();
        expect(screen.queryByRole("checkbox")).toBeNull();

        harness.failLoad = false;
        await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));

        // The stored choice is an empty list: the form shows "only", with nothing ticked, not the default.
        const only = await screen.findByRole("radio", { name: "Only the ones I tick below" });

        await vi.waitFor(() => expect(only.getAttribute("aria-checked")).toBe("true"));
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("builds a second change on the list being saved while the answer is read again, never on the list before the first", async () => {
        harness.stored = [DOCS, GMAIL];
        mount();

        const docs = await screen.findByRole("checkbox", { name: "Docs" });
        const gmail = await screen.findByRole("checkbox", { name: "Gmail" });

        await vi.waitFor(() => expect(docs.getAttribute("aria-checked")).toBe("true"));

        let release: () => void = () => {};

        // The refetch that follows the first save is held open.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this project predates Promise.withResolvers
        harness.gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const user = userEvent.setup();

        await user.click(docs);
        await vi.waitFor(() => expect(harness.saved).toEqual([{ projectId: "p1", serverKeys: [GMAIL] }]));
        await user.click(gmail);
        await vi.waitFor(() => expect(harness.saved.at(-1)).toEqual({ projectId: "p1", serverKeys: [] }));

        release();
    });
});
