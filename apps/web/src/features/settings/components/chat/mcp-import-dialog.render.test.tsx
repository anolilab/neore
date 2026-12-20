// @vitest-environment jsdom
/* eslint-disable testing-library/no-node-access -- where focus is (document.activeElement) is what the focus test asserts */

/**
 * The import dialog: shown only with the shell's capability and the flag; asks the computer with tool ids and a scope only;
 * sends the cloud nothing but the public addresses the person ticked on the computer; and a late answer is dropped.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import McpImportDialog from "./mcp-import-dialog";

const calls = vi.hoisted(() => {
    return {
        ask: vi.fn(),
        enabled: { value: true },
        openSettings: vi.fn(async () => undefined),
        save: vi.fn(),
        supported: { value: true },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/settings/hooks/use-mcp-import-enabled", () => {
    return { useMcpImportEnabled: () => calls.enabled.value };
});

vi.mock("@/lib/native/device-bridge", () => {
    return {
        importMcpServersFromComputer: calls.ask,
        openNativeDeviceSettings: calls.openSettings,
    };
});

vi.mock("@/lib/native/use-native-capability", () => {
    return { useSupportsMcpImport: () => calls.supported.value };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: { getAIUserPreferences: { queryKey: () => ["preferences"] } },
                    mcp_import: {
                        importMcpServers: {
                            mutationOptions: () => {
                                return { mutationFn: calls.save };
                            },
                        },
                    },
                },
            };
        },
    };
});

// The dialog's scroll area constructs a ResizeObserver; its close waits on `getAnimations`.
class ResizeObserverStub {
    disconnect() {
        return this;
    }

    observe() {
        return this;
    }

    unobserve() {
        return this;
    }
}

const ENTRY = "Import from other agents";
const FOOTER = "Added switched off. Sign-in and secrets are not copied.";
// Assembled here, never written whole.
const TOKEN = ["Canary", "Token", "0123456789", "abcdef"].join("");
const WHOLE_ACCOUNT_RE = /added to your whole account/;
const SWITCHED_OFF_RE = /Importing is switched off on this computer/;
const RAW_ERROR_RE = /Error invoking/;
const NO_FILE_RAW_RE = /no file to read/;
const NEEDS_COMPUTER_RE = /Needs this computer/;
const SAVED = [{ name: "Known", url: "https://known.example.com/mcp" }];

const setup = () => {
    const user = userEvent.setup();

    render(
        <QueryClientProvider client={new QueryClient()}>
            <McpImportDialog servers={SAVED} />
        </QueryClientProvider>,
    );

    return user;
};

const openAndAsk = async (user: ReturnType<typeof userEvent.setup>, answer: unknown) => {
    calls.ask.mockResolvedValueOnce(answer);
    await user.click(screen.getByRole("button", { name: ENTRY }));
    await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
    await user.click(screen.getByRole("button", { name: "Look on this computer" }));
};

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    Object.defineProperty(Element.prototype, "getAnimations", { configurable: true, value: () => [] });
    calls.enabled.value = true;
    calls.supported.value = true;
});

afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(Element.prototype, "getAnimations");
    calls.ask.mockReset();
    calls.save.mockReset();
    calls.openSettings.mockClear();
});

describe("the import dialog's entry", () => {
    it("renders nothing without the shell's capability", () => {
        calls.supported.value = false;
        setup();

        expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    });

    it("renders nothing while the flag is off", () => {
        calls.enabled.value = false;
        setup();

        expect(screen.queryByRole("button", { name: ENTRY })).toBeNull();
    });
});

describe("asking this computer", () => {
    it("starts with nothing ticked, and asks with tool ids and a scope only", async () => {
        expect.assertions(5);

        const user = setup();

        calls.ask.mockResolvedValueOnce([]);
        await user.click(screen.getByRole("button", { name: ENTRY }));

        expect(screen.getAllByRole("checkbox").every((box) => box.getAttribute("aria-checked") === "false")).toBe(true);
        expect(screen.getByRole("button", { name: "Look on this computer" }).hasAttribute("disabled")).toBe(true);

        await user.click(screen.getByRole("checkbox", { name: "Cursor" }));
        await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));

        expect(calls.ask).toHaveBeenCalledWith({ scope: "user", tools: ["claude", "cursor"] });
        expect(await screen.findByText("No servers were sent from this computer.")).toBeTruthy();
        expect(calls.save).not.toHaveBeenCalled();
    });

    it("offers VS Code only for a folder's files, and says a folder's servers join the whole account", async () => {
        expect.assertions(4);

        const user = setup();

        await user.click(screen.getByRole("button", { name: ENTRY }));

        expect(screen.queryByRole("checkbox", { name: "VS Code" })).toBeNull();

        await user.click(screen.getByRole("radio", { name: "The files of a folder you shared" }));

        expect(screen.getByRole("checkbox", { name: "VS Code" })).toBeTruthy();
        expect(screen.getByText(WHOLE_ACCOUNT_RE)).toBeTruthy();

        calls.ask.mockResolvedValueOnce([]);
        await user.click(screen.getByRole("checkbox", { name: "VS Code" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));

        expect(calls.ask).toHaveBeenCalledWith({ scope: "project", tools: ["vscode"] });
    });

    it("explains a switched-off computer, and opens its window, without the raw refusal", async () => {
        expect.assertions(3);

        const user = setup();

        calls.ask.mockRejectedValueOnce(new Error("Error invoking remote method 'x': Error: importing MCP servers is switched off on this computer"));
        await user.click(screen.getByRole("button", { name: ENTRY }));
        await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));

        // An alert, so a person using a screen reader hears it as it appears.
        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toMatch(SWITCHED_OFF_RE);
        expect(screen.queryByText(RAW_ERROR_RE)).toBeNull();

        await user.click(screen.getByRole("button", { name: "Open the Computer window" }));

        expect(calls.openSettings).toHaveBeenCalledTimes(1);
    });

    it("drops an answer that arrives after the dialog was closed and opened again", async () => {
        // `waitFor` re-runs its callback, so the count of assertions is not fixed.
        expect.hasAssertions();

        const user = setup();
        const deferred: { resolve?: (value: unknown) => void } = {};

        // Not `Promise.withResolvers`: the compiler's `lib` does not have it.
        const late = new Promise((resolve) => {
            deferred.resolve = resolve;
        });

        calls.ask.mockReturnValueOnce(late);
        await user.click(screen.getByRole("button", { name: ENTRY }));
        await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));

        expect(screen.getByRole("button", { name: "Waiting for this computer…" }).hasAttribute("disabled")).toBe(true);

        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await user.click(screen.getByRole("button", { name: ENTRY }));
        deferred.resolve?.([{ name: "late", protocol: "http", url: "https://late.example.com/mcp" }]);

        // A second question, answered after the late one: once its answer shows, the late one has had its turn.
        calls.ask.mockResolvedValueOnce([]);
        await user.click(screen.getByRole("checkbox", { name: "Cursor" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));
        await screen.findByText("No servers were sent from this computer.");

        expect(screen.queryByText("late")).toBeNull();
        expect(screen.queryByRole("list", { name: "Servers from this computer" })).toBeNull();
    });

    it("says what to do when an agent has no settings file, without the shell's own words", async () => {
        expect.hasAssertions();

        const user = setup();

        calls.ask.mockRejectedValueOnce(new Error("there is no file to read for these tools"));
        await user.click(screen.getByRole("button", { name: ENTRY }));
        await user.click(screen.getByRole("checkbox", { name: "Claude Code" }));
        await user.click(screen.getByRole("button", { name: "Look on this computer" }));

        expect(await screen.findByText("This computer has no settings file for the agents you picked.")).toBeTruthy();
        expect(screen.queryByText(NO_FILE_RAW_RE)).toBeNull();
    });
});

describe("what is sent to the cloud", () => {
    const answer = [
        { name: "docs", protocol: "http", url: "https://docs.example.com/mcp" },
        { name: "local", protocol: "http", url: "http://localhost:3000/mcp" },
        { name: "keyed", protocol: "sse", url: `https://h.example.com/mcp/${TOKEN}` },
        { name: "known", protocol: "http", url: "https://known.example.com/mcp" },
    ];

    it("shows each row with its verdict, hides an address that may hold a key, and offers only the ready ones", async () => {
        expect.assertions(7);

        const user = setup();

        await openAndAsk(user, answer);

        const list = await screen.findByRole("list", { name: "Servers from this computer" });

        expect(within(list).getByText("Will be added switched off")).toBeTruthy();
        expect(within(list).getByText(NEEDS_COMPUTER_RE)).toBeTruthy();
        expect(within(list).getByText("Skipped: the address may carry a key")).toBeTruthy();
        expect(within(list).getByText("Already added")).toBeTruthy();
        expect(document.body.textContent).not.toContain(TOKEN);
        expect(screen.getByRole("button", { name: "Add 1 server switched off" })).toBeTruthy();
        expect(screen.getByText(FOOTER)).toBeTruthy();
    });

    it("sends exactly a name, a protocol and an address of the public rows, and reports each result", async () => {
        expect.hasAssertions();

        const user = setup();

        calls.save.mockResolvedValueOnce({ results: [{ status: "written" }] });
        await openAndAsk(user, answer);
        await user.click(await screen.findByRole("button", { name: "Add 1 server switched off" }));

        await waitFor(() => expect(calls.save).toHaveBeenCalledTimes(1));

        const [body] = calls.save.mock.calls[0] as [{ servers: Record<string, string>[] }];

        expect(body).toStrictEqual({ servers: [{ name: "docs", protocol: "http", url: "https://docs.example.com/mcp" }] });
        expect(JSON.stringify(body)).not.toContain("localhost");
        expect(JSON.stringify(body)).not.toContain(TOKEN);
        expect(await screen.findByText("Added, switched off")).toBeTruthy();
    });

    it("announces the result in a status region and keeps the footer", async () => {
        expect.hasAssertions();

        const user = setup();

        calls.save.mockResolvedValueOnce({ results: [{ status: "written" }] });
        await openAndAsk(user, answer);
        await user.click(await screen.findByRole("button", { name: "Add 1 server switched off" }));

        await waitFor(() => expect(screen.getByRole("status").textContent).toBe("1 server was added, switched off."));
        expect(screen.getByText(FOOTER)).toBeTruthy();
    });

    it("sends nothing when no row is ready", async () => {
        expect.assertions(2);

        const user = setup();

        await openAndAsk(user, [{ name: "local", protocol: "http", url: "http://localhost:3000/mcp" }]);

        expect(await screen.findByRole("button", { name: "Add 0 servers switched off" })).toHaveProperty("disabled", true);
        expect(calls.save).not.toHaveBeenCalled();
    });

    it("says nothing about a row when the answer does not match what was sent", async () => {
        expect.assertions(2);

        const user = setup();

        calls.save.mockResolvedValueOnce({ results: [] });
        await openAndAsk(user, answer);
        await user.click(await screen.findByRole("button", { name: "Add 1 server switched off" }));

        expect(await screen.findByText("The answer did not match what was sent. Check the list of servers.")).toBeTruthy();
        expect(screen.queryByText("Added, switched off")).toBeNull();
    });
});

describe("focus", () => {
    // jsdom has no layout, so Base UI's tab trap cannot be driven here: the story's play function presses Tab in a real browser.
    it("moves into the dialog when it opens and returns to the entry button when it closes", async () => {
        expect.hasAssertions();

        const user = setup();
        const entry = screen.getByRole("button", { name: ENTRY });

        await user.click(entry);
        await waitFor(() => expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true));
        await user.keyboard("{Escape}");
        await waitFor(() => expect(document.activeElement).toBe(entry));
    });
});
