// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RequestSecretPrompt from "./request-secret-prompt";

const SHOW_REVEAL = /^Show /u;

const SECRET = "sk-live-0123456789-supersecret";

const { answer, preferencesRow, readFails, readHold, readPreferences, servers, thread } = vi.hoisted(() => {
    return {
        readHold: { current: null as Promise<void> | null },
        readFails: { current: false },
        preferencesRow: { current: undefined as { mcpServers?: { name: string; url: string }[] } | null | undefined },
        readPreferences: vi.fn(),
        thread: { current: { userId: "owner" } },
        answer: vi.fn(async (_variables: unknown) => {
            return { alreadyResolved: false, streamId: null };
        }),
        servers: { current: [] as { name: string; url: string }[] },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) => {
                    if (typeof strings === "string") {
                        return strings;
                    }

                    return strings.map((chunk, index) => `${chunk}${String(values[index] ?? "")}`).join("");
                },
            };
        },
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useSession: () => {
                        return { data: { user: { id: "owner" } } };
                    },
                },
            };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: thread.current, threadId: "thread-1" };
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
                            // A real cRPC `queryOptions` turns `skipToken` into a query that never runs.
                            queryOptions: (args: unknown) => {
                                return {
                                    queryFn:
                                        args === skipToken
                                            ? skipToken
                                            : async () => {
                                                  readPreferences();
                                                  await readHold.current;

                                                  if (readFails.current) {
                                                      throw new Error("offline");
                                                  }

                                                  return preferencesRow.current === undefined ? { mcpServers: servers.current } : preferencesRow.current;
                                              },
                                    queryKey: ["getAIUserPreferences"],
                                };
                            },
                        },
                    },
                },
                chat: {
                    request_secret: {
                        answerSecretRequest: {
                            mutationOptions: () => {
                                return { mutationFn: answer };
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

const TOO_EASY = /too easy to guess, so nothing was saved/u;
const SAVE = /^Save$/u;
const DECLINE = /Decline/u;
const FILES_ADDRESS = /https:\/\/files\.example\.com\/mcp/u;
const FILES_ADDRESS_HTTP = /http:\/\/files\.example\.com\/mcp/u;
const FILES_V2_ADDRESS = /https:\/\/files\.example\.com\/v2\/mcp/u;
const HIDDEN_QUERY = /hidden/u;
const TOO_LONG = /up to 500 characters/u;
const SERVERS_NOT_LOADED = /saved MCP servers could not be loaded/u;
const RETRY = /^Retry$/u;
const NO_SERVER = /no saved MCP server named Files/u;

const header = { header: "Authorization", kind: "mcp_header", server: "Files" } as const;

const part = (use: unknown, extra: Record<string, unknown> = {}): ToolPart =>
    ({
        approval: { id: "approval-1" },
        input: { label: "Files token", ...(use !== undefined && { use }), ...extra },
        state: "approval-requested",
        type: "tool-requestSecret",
    }) as unknown as ToolPart;

const mountCard = (use: unknown, children?: ReactNode, extra?: Record<string, unknown>) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <RequestSecretPrompt part={part(use, extra)} />
            {children}
        </QueryClientProvider>,
    );

    return client;
};

describe("the secret request card", () => {
    beforeEach(() => {
        thread.current = { userId: "owner" };
        preferencesRow.current = undefined;
        readHold.current = null;
        readFails.current = false;
        readPreferences.mockClear();
        answer.mockClear();
    });

    it("keeps the keyboard and autofill from changing a secret, hidden or revealed", async () => {
        const user = userEvent.setup();

        mountCard({ kind: "provider_key", provider: "openai" });

        const input = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");
        const keyboardAttributes = () => {
            return {
                autocapitalize: input.getAttribute("autocapitalize"),
                autocomplete: input.getAttribute("autocomplete"),
                autocorrect: input.getAttribute("autocorrect"),
                spellcheck: input.getAttribute("spellcheck"),
            };
        };
        const guarded = { autocapitalize: "none", autocomplete: "new-password", autocorrect: "off", spellcheck: "false" };

        expect(input.getAttribute("type")).toBe("password");
        expect(keyboardAttributes()).toStrictEqual(guarded);

        await user.click(screen.getByRole("button", { name: SHOW_REVEAL }));

        expect(input.getAttribute("type")).toBe("text");
        expect(keyboardAttributes()).toStrictEqual(guarded);
    });

    it("gives the reveal control a 44 by 44 pixel touch target on phones", () => {
        mountCard({ kind: "provider_key", provider: "openai" });

        expect(screen.getByRole("button", { name: SHOW_REVEAL }).className).toContain("max-sm:size-11");
    });

    it("sends the value exactly as typed, spaces at its ends included", async () => {
        mountCard({ kind: "provider_key", provider: "openai" });
        await userEvent.type(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), `  ${SECRET} `);
        await userEvent.click(screen.getByRole("button", { name: SAVE }));

        await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
        expect(answer.mock.calls[0]?.[0]).toMatchObject({ value: `  ${SECRET} ` });
    });

    it("keeps the value out of the mutation cache once the answer is sent", async () => {
        const user = userEvent.setup();

        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];

        const client = mountCard({ kind: "provider_key", provider: "openai" });
        const field = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");

        fireEvent.change(field, { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: SAVE }));

        await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
        expect(answer.mock.calls[0]?.[0]).toMatchObject({ value: SECRET });

        // Settled and reset: the cache would otherwise keep the variables for gcTime (five minutes by default).
        await waitFor(() =>
            expect(
                JSON.stringify(
                    client
                        .getMutationCache()
                        .getAll()
                        .map((mutation) => mutation.state.variables),
                ),
            ).not.toContain(SECRET),
        );
    });

    it("says in the card, tied to the field, that a failed save was not saved", async () => {
        const user = userEvent.setup();

        answer.mockRejectedValueOnce(new Error("network"));
        mountCard({ kind: "provider_key", provider: "openai" });

        const field = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");

        fireEvent.change(field, { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: SAVE }));

        const alert = await screen.findByText("It was not saved. Paste it again and save.");
        const refreshed = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");

        expect(alert.getAttribute("role")).toBe("alert");
        expect(refreshed.getAttribute("aria-describedby")).toContain(alert.id);
        expect(refreshed.getAttribute("aria-invalid")).toBe("true");
    });

    it("names the address of the server a header will be set on, scheme and path included, and nothing from the query", async () => {
        // eslint-disable-next-line unicorn/prefer-https -- the card has to show the scheme of a server saved over plain http
        servers.current = [{ name: "Files", url: "http://files.example.com/mcp?token=hidden" }];
        mountCard(header);

        expect(await screen.findByText(FILES_ADDRESS_HTTP)).toBeTruthy();
        expect(screen.queryByText(HIDDEN_QUERY)).toBeNull();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("shows the address of an https server and enables Save once a value is typed", async () => {
        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        mountCard(header);

        expect(await screen.findByText(FILES_ADDRESS)).toBeTruthy();

        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: SECRET } });

        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("tells a user whose preferences hold no servers at all that there is none, rather than staying silent", async () => {
        preferencesRow.current = null;
        mountCard(header);

        expect(await screen.findByText(NO_SERVER)).toBeTruthy();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("sends the address it displayed with a header save, so the server can refuse a server that moved", async () => {
        const user = userEvent.setup();

        servers.current = [{ name: "Files", url: "https://files.example.com/mcp?token=hidden" }];
        mountCard(header);

        await screen.findByText(FILES_ADDRESS);
        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: SAVE }));

        await waitFor(() => expect(answer).toHaveBeenCalled());
        expect(answer.mock.calls[0]?.[0]).toMatchObject({ approvalId: "approval-1", expectedUrl: "https://files.example.com/mcp?token=hidden" });
    });

    it("says the server's address changed and shows the current one when the save is refused for a moved server", async () => {
        const user = userEvent.setup();

        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        answer.mockImplementationOnce(async () => {
            servers.current = [{ name: "Files", url: "https://files.example.com/v2/mcp" }];

            throw Object.assign(new Error("changed"), { data: { code: "SECRET_SERVER_MOVED" } });
        });
        mountCard(header);

        expect(await screen.findByText(FILES_ADDRESS)).toBeTruthy();
        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: SAVE }));

        expect(await screen.findByText("This server's address changed. Check the address below and save again.")).toBeTruthy();
        expect(await screen.findByText(FILES_V2_ADDRESS)).toBeTruthy();
        expect(screen.queryByText("It was not saved. Paste it again and save.")).toBeNull();
    });

    it("says plainly why a secret that is too easy to guess was not saved", async () => {
        const user = userEvent.setup();

        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        answer.mockImplementationOnce(async () => {
            throw Object.assign(new Error("weak"), { data: { code: "SECRET_HEADER_WEAK", field: 0 } });
        });
        mountCard(header);
        await screen.findByText(FILES_ADDRESS);
        await user.click(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"));
        await user.paste("Bearer 4711");
        await user.click(screen.getByRole("button", { name: SAVE }));

        const alert = await screen.findByText(TOO_EASY);

        expect(alert.getAttribute("role")).toBe("alert");
        expect(screen.getByRole("button", { name: SAVE })).toBeTruthy();
    });

    it("says a failed read of the saved servers in the card, tied to the field, and loads them again on retry", async () => {
        const user = userEvent.setup();

        readFails.current = true;
        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        mountCard(header);

        const alert = await screen.findByText(SERVERS_NOT_LOADED);

        expect(alert.getAttribute("role")).toBe("alert");
        expect(screen.getByPlaceholderText("Paste it here — it is not shown in the chat").getAttribute("aria-describedby")).toContain(alert.id);
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);

        readFails.current = false;
        await user.click(screen.getByRole("button", { name: RETRY }));

        expect(await screen.findByText(FILES_ADDRESS)).toBeTruthy();
        expect(screen.queryByText(SERVERS_NOT_LOADED)).toBeNull();
    });

    it("announces a retry in flight, marks the button busy, and keeps the failure alert if the retry fails too", async () => {
        const user = userEvent.setup();

        readFails.current = true;
        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        mountCard(header);
        await screen.findByText(SERVERS_NOT_LOADED);

        const hold = { release: () => {} };

        readHold.current = new Promise<void>((resolve) => {
            hold.release = resolve;
        });
        await user.click(screen.getByRole("button", { name: RETRY }));

        const status = await screen.findByText("Loading…");
        const button = screen.getByRole("button", { name: RETRY }) as HTMLButtonElement;

        expect(status.getAttribute("role")).toBe("status");
        expect(button.disabled).toBe(true);
        expect(button.getAttribute("aria-busy")).toBe("true");

        hold.release();
        readHold.current = null;

        await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
        expect(screen.getByText(SERVERS_NOT_LOADED).getAttribute("role")).toBe("alert");
        expect((screen.getByRole("button", { name: RETRY }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("closes the card, with no form, when the server says the conversation moved on", async () => {
        const user = userEvent.setup();

        answer.mockRejectedValueOnce(Object.assign(new Error("closed"), { data: { code: "TOOL_REQUEST_ABANDONED" } }));
        mountCard({ kind: "provider_key", provider: "openai" });

        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: SAVE }));

        expect(await screen.findByText("Closed — the conversation moved on. Ask again in the chat.")).toBeTruthy();
        expect(screen.queryByPlaceholderText("Paste it here — it is not shown in the chat")).toBeNull();
    });

    it("stops offering Save when a refresh of the saved servers fails after an earlier good read", async () => {
        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];

        const client = mountCard(header);

        expect(await screen.findByText(FILES_ADDRESS)).toBeTruthy();

        readFails.current = true;
        await client.refetchQueries({ queryKey: ["getAIUserPreferences"] }).catch(() => undefined);

        expect(await screen.findByText(SERVERS_NOT_LOADED)).toBeTruthy();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByRole("button", { name: RETRY })).toBeTruthy();
    });

    it("toggles the field between password and text with the show/hide button", async () => {
        const user = userEvent.setup();

        mountCard({ kind: "provider_key", provider: "openai" });

        const field = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");

        expect(field.getAttribute("type")).toBe("password");

        await user.click(screen.getByRole("button", { name: "Show Files token" }));
        expect(field.getAttribute("type")).toBe("text");

        await user.click(screen.getByRole("button", { name: "Hide Files token" }));
        expect(field.getAttribute("type")).toBe("password");
    });

    it("shows the rule a value must meet before anything is typed, so a disabled Save has a visible reason", () => {
        mountCard({ kind: "provider_key", provider: "openai" }, undefined, { format: { prefix: "sk-" } });

        expect(screen.getByText("Starts with sk-")).toBeTruthy();
        expect(screen.queryByText("This does not look right: it must start with sk-.")).toBeNull();
    });

    it("refuses a value that misses the declared prefix before sending, and accepts one that fits", async () => {
        const user = userEvent.setup();

        mountCard({ kind: "provider_key", provider: "openai" }, undefined, { format: { prefix: "sk-" } });

        const field = screen.getByPlaceholderText("Paste it here — it is not shown in the chat");

        await user.clear(field);
        await user.type(field, "nope-123");
        // The problem is named once the person leaves the field, not on every keystroke.
        expect(screen.queryByText("This does not look right: it must start with sk-.")).toBeNull();
        act(() => {
            field.blur();
        });
        expect(screen.getByText("This does not look right: it must start with sk-.").getAttribute("role")).toBe("alert");
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
        fireEvent.submit(field);
        expect(answer).not.toHaveBeenCalled();

        await user.clear(field);
        await user.type(field, "sk-123");
        expect(screen.queryByText("This does not look right: it must start with sk-.")).toBeNull();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("asks for every field of a card with several, and sends them together in one answer", async () => {
        const user = userEvent.setup();

        const fields = [
            { label: "Username", name: "username", use: { kind: "provider_key", provider: "openai" } },
            { label: "Password", name: "password", use: { kind: "provider_key", provider: "groq" } },
        ];

        mountCard(undefined, undefined, { fields });

        // Each input is found by its own label, so a label that stops pointing at its field fails here.
        const first = screen.getByLabelText("Username");
        const second = screen.getByLabelText("Password");

        expect(first.getAttribute("type")).toBe("password");
        expect(second.getAttribute("type")).toBe("password");

        await user.clear(first);
        await user.type(first, "alice");
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);

        fireEvent.change(second, { target: { value: SECRET } });
        await user.click(screen.getByRole("button", { name: "Show Password" }));
        expect(second.getAttribute("type")).toBe("text");
        expect(first.getAttribute("type")).toBe("password");

        await user.click(screen.getByRole("button", { name: SAVE }));

        await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
        expect(answer.mock.calls[0]?.[0]).toMatchObject({ expectedUrl: "", more: [{ expectedUrl: "", value: SECRET }], value: "alice" });
    });

    it("shows a visible focus ring on the card, where focus lands after a send", () => {
        mountCard({ kind: "provider_key", provider: "openai" });

        const className = screen.getByRole("group").getAttribute("class") ?? "";

        expect(className).toContain("focus-visible:ring-2");
        expect(className).toContain("focus-visible:ring-ring");
    });

    it("refuses a provider key longer than the server takes before sending, keeping what was typed", async () => {
        mountCard({ kind: "provider_key", provider: "openai" });

        const field = screen.getByPlaceholderText("Paste it here — it is not shown in the chat") as HTMLInputElement;

        fireEvent.change(field, { target: { value: "k".repeat(501) } });

        expect(screen.getByText(TOO_LONG)).toBeTruthy();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
        expect(field.value).toHaveLength(501);

        fireEvent.submit(field);

        expect(answer).not.toHaveBeenCalled();
        expect(field.value).toHaveLength(501);
    });

    it("lets a header value run past a provider key's limit", async () => {
        servers.current = [{ name: "Files", url: "https://files.example.com/mcp" }];
        mountCard(header);

        await screen.findByText(FILES_ADDRESS);
        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: "t".repeat(2000) } });

        expect(screen.queryByText(TOO_LONG)).toBeNull();
        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("cannot be saved when no saved server has that name, but can still be declined", async () => {
        servers.current = [{ name: "Other", url: "https://other.example.com/mcp" }];
        mountCard(header);

        expect(await screen.findByText(NO_SERVER)).toBeTruthy();

        fireEvent.change(screen.getByPlaceholderText("Paste it here — it is not shown in the chat"), { target: { value: SECRET } });

        expect((screen.getByRole("button", { name: SAVE }) as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole("button", { name: DECLINE }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("shows a viewer who is not the owner neither the owner's servers nor a missing-server line, and reads nothing", () => {
        thread.current = { userId: "someone-else" };
        servers.current = [{ name: "Other", url: "https://other.example.com/mcp" }];
        mountCard(header);

        expect(screen.getByText("Set as the Authorization header on your Files MCP server")).toBeTruthy();
        expect(screen.queryByText(NO_SERVER)).toBeNull();
        expect(screen.queryByPlaceholderText("Paste it here — it is not shown in the chat")).toBeNull();
        expect(readPreferences).not.toHaveBeenCalled();
    });
});
