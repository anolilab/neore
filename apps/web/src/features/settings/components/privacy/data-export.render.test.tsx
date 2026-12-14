// @vitest-environment jsdom
/* eslint-disable testing-library/no-node-access -- where focus sits (document.activeElement) is what the focus test asserts */

/** The data export card: a second download for the removed callback hosts, offered only when the export has that file. */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        calls: [] as string[],
        errors: [] as string[],
        impersonation: "self" as "impersonating" | "self" | "unknown",
        release: undefined as (() => void) | undefined,
        userId: "user-a",
        sessionUser: "user-a",
        askedFor: [] as unknown[],
        sessionReads: [] as unknown[],
        impersonatedBy: undefined as string | undefined,
        hold: false,
        nullUrl: false,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("sonner", () => {
    return {
        toast: {
            error: (message: string) => {
                harness.errors.push(message);
            },
            success: vi.fn(),
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return {
        api: {
            gdpr: {
                functions: {
                    getExportDownloadUrl: "getExportDownloadUrl",
                    getExportRevocationsDownloadUrl: "getExportRevocationsDownloadUrl",
                },
            },
        },
    };
});
vi.mock("@/components/settings/settings-card", () => {
    return { default: ({ children }: { children?: ReactNode }) => <section>{children}</section> };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: harness.userId } } };
        },
    };
});
vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonationState: () => harness.impersonation };
});
vi.mock("@/lib/auth/client", () => {
    return {
        authClient: {
            getSession: async (options?: unknown) => {
                harness.sessionReads.push(options);

                return { data: { session: { impersonatedBy: harness.impersonatedBy }, user: { id: harness.sessionUser } } };
            },
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const noop = {
        mutationOptions: () => {
            return {
                mutationFn: async () => {
                    return {};
                },
            };
        },
    };

    return {
        useCRPC: () => {
            return { gdpr: { functions: { cancelStuckExport: noop, getGdprStatus: { queryKey: () => ["gdpr-status"] }, requestDataExport: noop } } };
        },
        useLunoraActionOptions: (reference: string) => {
            return {
                mutationFn: async (variables: unknown) => {
                    harness.calls.push(reference);
                    harness.askedFor.push(variables);

                    if (harness.hold) {
                        await new Promise<void>((resolve) => {
                            harness.release = resolve;
                        });
                    }

                    return { expiresAt: null, url: harness.nullUrl ? null : `https://files.example/${reference}` };
                },
            };
        },
    };
});

const { default: DataExport } = await import("./data-export");
const { onlineManager, QueryClient, QueryClientProvider } = await import("@tanstack/react-query");

const completed = { _id: "e1", expiresAt: Date.now() + 86_400_000, hasFile: true, status: "completed" };

const renderCard = (exportStatus: Parameters<typeof DataExport>[0]["exportStatus"]) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <DataExport exportStatus={exportStatus} isLoading={false} />
        </QueryClientProvider>,
    );

describe("DataExport removed hosts download", () => {
    beforeEach(() => {
        harness.calls = [];
        harness.errors = [];
        harness.hold = false;
        harness.nullUrl = false;
        harness.userId = "user-a";
        harness.sessionUser = "user-a";
        harness.askedFor = [];
        harness.sessionReads = [];
        harness.impersonatedBy = undefined;
        harness.impersonation = "self";
        vi.spyOn(globalThis, "open").mockImplementation(() => null);
    });

    it("offers the removed hosts file next to the main download when the export has one", async () => {
        renderCard({ ...completed, hasRevocationsFile: true });

        expect(screen.getByRole("button", { name: "Download Export" })).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Download Removed Hosts" }));

        await waitFor(() => {
            expect(harness.calls).toEqual(["getExportRevocationsDownloadUrl"]);
        });
        await waitFor(() => {
            expect(globalThis.open).toHaveBeenCalledWith("https://files.example/getExportRevocationsDownloadUrl", "_blank", "noopener,noreferrer");
        });
        // A blocked popup leaves no sign on the page, so the link stays for the owner to use.
        expect(screen.queryByRole("link", { name: "Open the download" })).toBeNull();
    });

    it("shows no removed hosts link for an export without that file", () => {
        renderCard(completed);

        expect(screen.getByRole("button", { name: "Download Export" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Download Removed Hosts" })).toBeNull();
    });

    it("refuses a download while offline instead of queuing it", async () => {
        onlineManager.setOnline(false);

        try {
            renderCard(completed);
            fireEvent.click(screen.getByRole("button", { name: "Download Export" }));

            await waitFor(() => {
                expect(harness.errors).toEqual(["You are offline. Try again when the connection returns."]);
            });
            expect(harness.calls).toEqual([]);
        } finally {
            onlineManager.setOnline(true);
        }
    });

    it("names the account in the request, and does not open the file when the signed-in account changed to another", async () => {
        harness.hold = true;
        renderCard(completed);

        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));
        await waitFor(() => {
            expect(harness.calls).toHaveLength(1);
        });

        expect(harness.askedFor).toEqual([{ expectedUserId: "user-a" }]);

        // The card is not told: the session itself now names another account when the link arrives.
        harness.sessionUser = "user-b";
        harness.release?.();

        await waitFor(() => {
            expect(harness.errors).toEqual(["Failed to download export"]);
        });
        expect(globalThis.open).not.toHaveBeenCalled();
    });

    it("does not ask for a link when the signed-in account is not the one the card shows", async () => {
        harness.sessionUser = "user-b";
        renderCard(completed);

        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));

        await waitFor(() => {
            expect(harness.errors).toEqual(["Failed to download export"]);
        });
        expect(harness.calls).toEqual([]);
    });

    it("keeps focus on the download button while the link is prepared", async () => {
        harness.hold = true;
        renderCard(completed);

        const button = screen.getByRole("button", { name: "Download Export" });

        button.focus();
        fireEvent.click(button);
        await waitFor(() => {
            expect(harness.calls).toHaveLength(1);
        });

        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Preparing..." }));

        harness.release?.();
        await waitFor(() => {
            expect(document.activeElement).toBe(screen.getByRole("button", { name: "Download Export" }));
        });
    });

    it("says so and reads the export status again when the removed hosts file is gone", async () => {
        harness.nullUrl = true;

        const client = new QueryClient();
        const invalidate = vi.spyOn(client, "invalidateQueries");

        render(
            <QueryClientProvider client={client}>
                <DataExport exportStatus={{ ...completed, hasRevocationsFile: true }} isLoading={false} />
            </QueryClientProvider>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Download Removed Hosts" }));

        await waitFor(() => {
            expect(harness.errors).toEqual(["This download is no longer available."]);
        });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["gdpr-status"] });
        expect(globalThis.open).not.toHaveBeenCalled();
    });

    it("keeps the signed URL out of the page, and opens it only if a fresh read still names the account that asked", async () => {
        const view = renderCard(completed);

        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));

        const open = await screen.findByRole("button", { name: "Open the download" });

        expect(screen.queryByRole("link", { name: "Open the download" })).toBeNull();
        expect(harness.sessionReads.length).toBeGreaterThan(0);
        expect(harness.sessionReads.every((options) => JSON.stringify(options) === JSON.stringify({ query: { disableCookieCache: true } }))).toBe(true);

        // The cached hook still says A, but the fresh read says B: pressing it opens nothing, and the link goes.
        harness.sessionUser = "user-b";
        const staleTab = { close: vi.fn(), location: { href: "" }, opener: {} as unknown };

        vi.mocked(globalThis.open)
            .mockReset()
            .mockReturnValue(staleTab as unknown as Window);
        const readsBefore = harness.sessionReads.length;

        fireEvent.click(open);

        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "Open the download" })).toBeNull();
        });
        expect(harness.sessionReads.length).toBeGreaterThan(readsBefore);
        // The blank tab opened inside the press is closed, and never given the URL.
        expect(staleTab.close).toHaveBeenCalled();
        expect(staleTab.location.href).toBe("");

        view.unmount();
    });

    it("opens a blank tab inside the press and gives it the URL once the fresh session check passes", async () => {
        renderCard(completed);
        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));

        const press = await screen.findByRole("button", { name: "Open the download" });
        const tab = { close: vi.fn(), location: { href: "" }, opener: {} as unknown };

        vi.mocked(globalThis.open)
            .mockReset()
            .mockReturnValue(tab as unknown as Window);
        fireEvent.click(press);

        // Synchronously, before any session read has settled.
        expect(globalThis.open).toHaveBeenCalledWith("about:blank", "_blank");
        expect(tab.location.href).toBe("");

        await waitFor(() => {
            expect(tab.location.href).toBe("https://files.example/getExportDownloadUrl");
        });
        expect(tab.close).not.toHaveBeenCalled();
    });

    it("refuses a download, and opens nothing, while the session is an admin impersonating the owner", async () => {
        harness.impersonatedBy = "admin-1";
        renderCard(completed);

        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));

        await waitFor(() => {
            expect(harness.errors).toEqual(["Failed to download export"]);
        });
        expect(harness.calls).toEqual([]);
        expect(globalThis.open).not.toHaveBeenCalled();
    });
});
