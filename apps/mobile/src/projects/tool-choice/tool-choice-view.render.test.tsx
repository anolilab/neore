// @vitest-environment jsdom
import { api } from "@neore/backend/api";
import { connectorServerKey, mcpServerKey } from "@neore/backend/bots/tool-selectors";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SKILL_CHOICE, skillChoiceText } from "./skill-choice";
import { toolChoiceText } from "./text";
import { ToolChoiceView } from "./tool-choice-view";

const { action, mutation, offline, query, reportRead, write } = vi.hoisted(() => {
    // `reportRead` is stable, as the offline provider's is: a new function each render would restart the hook's read.
    return { action: vi.fn(), mutation: vi.fn(), offline: { refreshTick: 0 }, query: vi.fn(), reportRead: vi.fn(), write: { disabled: false, reason: undefined as string | undefined } };
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook imports the client itself
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { action, mutation, query };
            },
        }) as never,
);

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook reads the signed-in account itself
vi.mock(import("@/auth/auth-state"), () => {
    // One object, as the provider's state is: a new user each render would restart the hook's read.
    const auth = { hasToken: true, status: "signed-in", user: { id: "user-1" } };

    return { useAuth: () => auth } as never;
});

// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the hook reads the connection state itself
vi.mock(
    import("@/offline/offline-context"),
    () =>
        ({
            useOffline: () => {
                return { refreshTick: offline.refreshTick, reportRead };
            },
            useWriteControl: () => write,
        }) as never,
);

// The native primitives as plain DOM elements; react-native's own cannot load in Node.
// eslint-disable-next-line no-restricted-syntax -- there is nothing to inject: the view imports the primitives itself
vi.mock(
    import("react-native"),
    () =>
        ({
            Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
                <button disabled={disabled} onClick={onPress} type="button">
                    {children}
                </button>
            ),
            ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
            Switch: ({ accessibilityLabel, disabled, onValueChange, value }: { accessibilityLabel?: string; disabled?: boolean; onValueChange?: (isOn: boolean) => void; value?: boolean }) => (
                <input aria-label={accessibilityLabel} checked={value} disabled={disabled} onChange={() => onValueChange?.(!value)} role="switch" type="checkbox" />
            ),
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

const text = toolChoiceText();
const RADIO_MARKER = /^[◉○]/u;
const serverUrl = "https://docs.example.com/mcp";
const serverKey = mcpServerKey(serverUrl) as string;
const wikiKey = mcpServerKey("https://team-notes.example.com/mcp") as string;
const linearKey = connectorServerKey("linear") as string;
const connected = { hasRefreshToken: true, status: "connected" };
const mounted: Root[] = [];

interface World {
    connectors?: unknown[];
    mcpServers?: { name: string; url: string }[];
    saved: string[] | null;
}

const serve = ({ connectors, mcpServers, saved }: World) => {
    query.mockImplementation(async (reference: unknown) => {
        if (reference === api.projects.tool_choice.getProjectToolChoice) {
            return saved;
        }

        if (reference === api.auth.functions.getAIUserPreferences) {
            return { mcpServers: mcpServers ?? [{ name: "Docs", url: serverUrl }, { name: "Wiki", url: "https://team-notes.example.com/mcp" }] };
        }

        return connectors ?? [{ connection: connected, name: "Linear", slug: "linear" }];
    });
};

const mount = async () => {
    const node = document.createElement("div");
    const root = createRoot(node);

    document.body.append(node);
    mounted.push(root);
    await act(async () => {
        root.render(<ToolChoiceView projectId="project-1" />);
    });
};

/** A reconnect: the offline provider's refresh tick moves, and the mounted screen renders again. */
const reconnect = async () => {
    offline.refreshTick += 1;
    await act(async () => {
        mounted.at(-1)?.render(<ToolChoiceView projectId="project-1" />);
    });
};

const control = (label: string): HTMLElement => {
    // A radio's text starts with its marker (◉ or ○).
    const found = [...document.body.querySelectorAll<HTMLElement>("button, input")].find((element) => element.textContent?.replace(RADIO_MARKER, "") === label || element.getAttribute("aria-label") === label);

    if (!found) {
        throw new Error(`No control "${label}" in: ${document.body.textContent}`);
    }

    return found;
};

const press = async (label: string) => {
    await act(async () => {
        control(label).click();
    });
};

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    mutation.mockReset();
    mutation.mockResolvedValue(null);
    query.mockReset();
    offline.refreshTick = 0;
    write.disabled = false;
    write.reason = undefined;
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    document.body.replaceChildren();
});

describe("a project's servers and apps", () => {
    it("starts from every server, with no list, until the person narrows it", async () => {
        serve({ saved: null });
        await mount();

        expect(document.body.textContent).toContain(text.all);
        expect(document.body.querySelector("[role=switch]")).toBeNull();
        expect(mutation).not.toHaveBeenCalled();
    });

    it("saves 'only' from the servers a key can name, online only, then offers each as a switch", async () => {
        serve({ saved: null });
        await mount();

        await press(text.only);

        expect(mutation).toHaveBeenCalledWith(expect.anything(), { projectId: "project-1", serverKeys: [serverKey, wikiKey, linearKey] }, { onlineOnly: true });
        expect((control("Docs") as HTMLInputElement).checked).toBe(true);
    });

    it("saves a switch built on the saved list, keeping a key the catalog no longer offers", async () => {
        serve({ saved: [serverKey, "mcp=https%3A%2F%2Fgone.example.com", linearKey] });
        await mount();

        expect((control("Wiki") as HTMLInputElement).checked).toBe(false);

        await press("Linear");

        expect(mutation).toHaveBeenLastCalledWith(
            expect.anything(),
            { projectId: "project-1", serverKeys: [serverKey, "mcp=https%3A%2F%2Fgone.example.com"] },
            { onlineOnly: true },
        );
    });

    it("saves `null` for every server again, and an empty list is none", async () => {
        serve({ saved: [] });
        await mount();

        expect(document.body.querySelectorAll("[role=switch]:checked")).toHaveLength(0);

        await press(text.all);

        expect(mutation).toHaveBeenCalledWith(expect.anything(), { projectId: "project-1", serverKeys: null }, { onlineOnly: true });
    });

    it("shows servers at one address disabled with the reason, never hidden or switched on", async () => {
        serve({
            mcpServers: [
                { name: "One", url: serverUrl },
                { name: "Two", url: serverUrl },
            ],
            saved: [serverKey],
        });
        await mount();

        expect((control("One") as HTMLInputElement).disabled).toBe(true);
        expect((control("Two") as HTMLInputElement).checked).toBe(false);
        expect(document.body.textContent).toContain(text.shared);
    });

    it("says the read failed, never 'every server', and reads again on retry", async () => {
        query.mockRejectedValue(new Error("offline"));
        await mount();

        expect(document.body.textContent).toContain(text.loadFailed);
        expect(document.body.textContent).not.toContain(text.all);

        serve({ saved: null });
        await press(text.retry);

        expect(document.body.textContent).toContain(text.all);
    });

    it("shows a refused save in the phone's words and leaves the saved choice", async () => {
        serve({ saved: null });
        mutation.mockRejectedValueOnce(Object.assign(new Error("server text"), { data: { code: "PROJECT_TOOL_CHOICE_FULL" } }));
        await mount();

        await press(text.only);

        expect(document.body.textContent).toContain(text.full);
        expect(document.body.textContent).not.toContain("server text");
        expect(document.body.querySelector("[role=switch]")).toBeNull();
    });

    it("changes nothing while the connection is off", async () => {
        serve({ saved: null });
        write.disabled = true;
        write.reason = "Unavailable offline. Reconnect to send.";
        await mount();

        expect((control(text.only) as HTMLButtonElement).disabled).toBe(true);
        expect(document.body.textContent).toContain("Unavailable offline. Reconnect to send.");

        await press(text.only);

        expect(mutation).not.toHaveBeenCalled();
    });

    it("reads the choice again after a reconnect, so the next change is built on what the server holds now", async () => {
        serve({ saved: [serverKey] });
        await mount();

        expect((control("Docs") as HTMLInputElement).checked).toBe(true);

        // Another device switched Docs off and Wiki on while this phone was away.
        serve({ saved: [wikiKey] });
        await reconnect();

        expect((control("Docs") as HTMLInputElement).checked).toBe(false);
        expect((control("Wiki") as HTMLInputElement).checked).toBe(true);

        await press("Linear");

        expect(mutation).toHaveBeenLastCalledWith(expect.anything(), { projectId: "project-1", serverKeys: [wikiKey, linearKey] }, { onlineOnly: true });
    });

    it("sends one save for two presses in one frame", async () => {
        serve({ saved: [serverKey] });
        await mount();

        // Both presses land inside one act scope, as two presses in a frame do on the phone: no render lands between them.
        act(() => {
            control(text.all).click();
            control(text.all).click();
        });
        await act(async () => undefined);

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation).toHaveBeenCalledWith(expect.anything(), { projectId: "project-1", serverKeys: null }, { onlineOnly: true });
    });

    it("keeps a save when a read that began before the save finished answers with the list from before it", async () => {
        serve({ saved: [serverKey] });
        await mount();

        let finishSave: () => void = () => undefined;

        mutation.mockImplementationOnce(
            async () =>
                await new Promise<null>((resolve) => {
                    finishSave = () => resolve(null);
                }),
        );
        await press("Wiki");

        // A reconnect reads while the save is out, and its answer is the choice as it stood before the save.
        const read = Promise.withResolvers<void>();

        const answerOthers = query.getMockImplementation() as (reference: unknown) => Promise<unknown>;

        query.mockImplementation(async (reference: unknown) => {
            if (reference === api.projects.tool_choice.getProjectToolChoice) {
                await read.promise;

                return [serverKey];
            }

            return await answerOthers(reference);
        });
        await reconnect();
        await act(async () => {
            finishSave();
        });
        await act(async () => {
            read.resolve();
        });

        expect((control("Wiki") as HTMLInputElement).checked).toBe(true);
    });

    it("keeps what is shown when the read after a reconnect fails", async () => {
        serve({ saved: [serverKey] });
        await mount();

        query.mockRejectedValue(new Error("offline"));
        await reconnect();

        expect((control("Docs") as HTMLInputElement).checked).toBe(true);
        expect(document.body.textContent).not.toContain(text.loadFailed);
    });
});

describe("the project's skills on the same screen", () => {
    const words = skillChoiceText();

    const mountSkills = async (saved: string[] | null) => {
        const skill = (id: string, fields: { enabled?: boolean; userId?: string }) => {
            return { _id: id, enabled: true, isInstalled: false, name: id, slug: id, userId: "user-1", ...fields };
        };

        query.mockResolvedValue(saved);
        action.mockResolvedValue([skill("draft", { enabled: false }), skill("notes", {}), skill("team", { enabled: false, userId: "colleague" })]);

        const node = document.createElement("div");
        const root = createRoot(node);

        document.body.append(node);
        mounted.push(root);
        await act(async () => {
            root.render(<ToolChoiceView projectId="project-1" source={SKILL_CHOICE} />);
        });
    };

    it("starts a list with every skill the person has added, by id, and says which one is off", async () => {
        await mountSkills(null);
        await press(words.only);

        expect(mutation).toHaveBeenCalledWith(api.projects.skill_choice.setProjectSkillChoice, { projectId: "project-1", skillIds: ["notes", "draft"] }, { onlineOnly: true });
        expect(document.body.textContent).toContain(words.off);
        expect(document.body.textContent).not.toContain("team");
    });

    it("saves the list as a skill is switched off, and `null` for every skill again", async () => {
        await mountSkills(["notes", "elsewhere"]);
        await press("notes /notes");

        expect(mutation).toHaveBeenLastCalledWith(api.projects.skill_choice.setProjectSkillChoice, { projectId: "project-1", skillIds: ["elsewhere"] }, { onlineOnly: true });

        await press(words.all);

        expect(mutation).toHaveBeenLastCalledWith(api.projects.skill_choice.setProjectSkillChoice, { projectId: "project-1", skillIds: null }, { onlineOnly: true });
    });
});
