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
        hold: false,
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
            return { gdpr: { functions: { cancelStuckExport: noop, requestDataExport: noop } } };
        },
        useLunoraActionOptions: (reference: string) => {
            return {
                mutationFn: async () => {
                    harness.calls.push(reference);

                    if (harness.hold) {
                        await new Promise<void>((resolve) => {
                            harness.release = resolve;
                        });
                    }

                    return { expiresAt: null, url: `https://files.example/${reference}` };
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
        harness.userId = "user-a";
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

    it("does not open a link that arrives after the account changed", async () => {
        harness.hold = true;

        const { rerender } = renderCard(completed);

        fireEvent.click(screen.getByRole("button", { name: "Download Export" }));
        await waitFor(() => {
            expect(harness.calls).toHaveLength(1);
        });

        harness.userId = "user-b";
        rerender(
            <QueryClientProvider client={new QueryClient()}>
                <DataExport exportStatus={completed} isLoading={false} />
            </QueryClientProvider>,
        );
        harness.release?.();

        await waitFor(() => {
            expect(harness.errors).toEqual(["Failed to download export"]);
        });
        expect(globalThis.open).not.toHaveBeenCalled();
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
});
