// @vitest-environment jsdom

/**
 * The form for a person's own OAuth client: the secret field is write-only (never filled from what is saved, cleared once sent),
 * a save sends only what was typed, and the redirect address to register is shown with a way to copy it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { OwnClientDialog } from "./own-client-dialog";

const harness = vi.hoisted(() => {
    return { fail: false, save: vi.fn() };
});

const REDIRECT = "https://app.example/dashboard/settings/connectors/callback";
const SECRET = "typed-secret-value";
const NEEDS_CLIENT_TEXT = /auth\.example does not register apps automatically/u;
const SECRET_REMOVED_TEXT = /the saved secret is removed/u;

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/components/copy-button", () => {
    return {
        default: ({ textToCopy }: { textToCopy: string }) => (
            <button data-copy={textToCopy} type="button">
                Copy to clipboard
            </button>
        ),
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                connectors: {
                    mcp_oauth_clients: {
                        saveMcpOAuthClient: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (variables: object) => {
                                        harness.save(variables);

                                        if (harness.fail) {
                                            throw new Error("You can keep at most 100 OAuth clients");
                                        }

                                        return { hasSecret: true, updatedAt: 1 };
                                    },
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const show = (properties: Partial<Parameters<typeof OwnClientDialog>[0]> = {}) => {
    const onSaved = vi.fn();

    render(
        <QueryClientProvider client={new QueryClient()}>
            <OwnClientDialog onOpenChange={vi.fn()} onSaved={onSaved} serverName="Docs" {...properties} />
        </QueryClientProvider>,
    );

    return { onSaved };
};

describe(OwnClientDialog, () => {
    beforeEach(() => {
        harness.fail = false;
        harness.save.mockReset();
    });

    it("asks for a client when a sign-in needs one, showing the redirect address with a copy button", async () => {
        show({ authorizationServerHost: "auth.example", redirectUri: REDIRECT });

        expect(await screen.findByText(NEEDS_CLIENT_TEXT)).toBeDefined();
        expect((screen.getByLabelText("Redirect URI to register") as HTMLInputElement).value).toBe(REDIRECT);
        expect(screen.getByRole("button", { name: "Copy to clipboard" }).dataset.copy).toBe(REDIRECT);
        expect(screen.getByRole("button", { name: "Save and continue" })).toBeDefined();
    });

    it("keeps the secret field a write-only password input", async () => {
        show();

        const field = (await screen.findByLabelText("Client secret (optional)")) as HTMLInputElement;

        expect(field.type).toBe("password");
        expect(field.autocomplete).toBe("new-password");
    });

    it("saves the client id and the typed secret, then clears the field", async () => {
        const user = userEvent.setup();
        const { onSaved } = show();

        await user.type(await screen.findByLabelText("Client ID"), "  my-client  ");
        await user.type(screen.getByLabelText("Client secret (optional)"), SECRET);
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(onSaved).toHaveBeenCalled());
        expect(harness.save).toHaveBeenCalledWith({ clientId: "my-client", clientSecret: SECRET, serverName: "Docs" });
        expect((screen.getByLabelText("Client secret (optional)") as HTMLInputElement).value).toBe("");
    });

    it("sends no secret when none was typed", async () => {
        const user = userEvent.setup();

        show();

        await user.type(await screen.findByLabelText("Client ID"), "public-client");
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(harness.save).toHaveBeenCalledWith({ clientId: "public-client", serverName: "Docs" }));
    });

    it("does not save without a client id", async () => {
        show();

        expect(((await screen.findByRole("button", { name: "Save" })) as HTMLButtonElement).disabled).toBe(true);
    });

    it("never fills the secret from what is saved, and keeps it unless asked to remove it", async () => {
        const user = userEvent.setup();

        show({ existing: { clientId: "saved-client", hasSecret: true, serverName: "Docs", serverUrl: "https://docs.example/mcp", updatedAt: 1 } });

        const field = (await screen.findByLabelText("Client secret (optional)")) as HTMLInputElement;

        expect(field.value).toBe("");
        expect(field.placeholder).toBe("A secret is saved. Type a new one to replace it.");
        expect((screen.getByLabelText("Client ID") as HTMLInputElement).value).toBe("saved-client");

        await user.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => expect(harness.save).toHaveBeenCalledWith({ clientId: "saved-client", serverName: "Docs" }));
    });

    it("asks the server to remove the saved secret when the box is ticked", async () => {
        const user = userEvent.setup();

        show({ existing: { clientId: "saved-client", hasSecret: true, serverName: "Docs", serverUrl: "https://docs.example/mcp", updatedAt: 1 } });

        await user.click(await screen.findByRole("checkbox", { name: "Remove the saved secret (a public client)" }));
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(harness.save).toHaveBeenCalledWith({ clearSecret: true, clientId: "saved-client", serverName: "Docs" }));
    });

    it("warns that a changed client id drops the saved secret unless a new one is typed", async () => {
        const user = userEvent.setup();

        show({ existing: { clientId: "saved-client", hasSecret: true, serverName: "Docs", serverUrl: "https://docs.example/mcp", updatedAt: 1 } });

        await user.type(await screen.findByLabelText("Client ID"), "-2");

        expect(screen.getByText(SECRET_REMOVED_TEXT)).toBeDefined();

        await user.type(screen.getByLabelText("Client secret (optional)"), "x");

        expect(screen.queryByText(SECRET_REMOVED_TEXT)).toBeNull();
    });

    it("says it failed, keeps the dialog open and does not hand the secret back", async () => {
        harness.fail = true;

        const user = userEvent.setup();
        const { onSaved } = show();

        await user.type(await screen.findByLabelText("Client ID"), "my-client");
        await user.type(screen.getByLabelText("Client secret (optional)"), SECRET);
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(await screen.findByRole("alert")).toHaveProperty("textContent", "You can keep at most 100 OAuth clients");
        expect(onSaved).not.toHaveBeenCalled();
        expect((screen.getByLabelText("Client secret (optional)") as HTMLInputElement).value).toBe("");
        expect(document.body.textContent).not.toContain(SECRET);
    });
});
