import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const backend = vi.hoisted(() => {
    return {
        afterFirstPaint: true,
        connectors: [] as { kind: "error" | "signed_out"; name: string; slug: string }[],
        flag: true,
        reads: 0,
        started: [] as { connectorSlug: string; returnTo?: string }[],
        userId: "user-a",
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { connectors: { oauth: { startConnectorOAuth: "start" } } } };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: backend.userId } } };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => backend.afterFirstPaint };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => backend.flag };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                connectors: {
                    signed_out: {
                        listMySignedOutConnectors: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        backend.reads += 1;

                                        return backend.connectors;
                                    },
                                    queryKey: ["signed-out"],
                                };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: () => {
            return {
                mutationFn: async (args: { connectorSlug: string; returnTo?: string }) => {
                    backend.started.push(args);

                    return { url: "https://provider.example/authorize" };
                },
            };
        },
    };
});

const { default: ConnectorSignInNotice } = await import("./connector-sign-in-notice");
const { default: ConnectorStateCard } = await import("./connector-state-card");

const assign = vi.fn();

const withClient = (children: ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

const NOTION = { kind: "signed_out" as const, name: "Notion", slug: "notion" };
const LINEAR = { kind: "error" as const, name: "Linear", slug: "linear" };

beforeEach(() => {
    backend.afterFirstPaint = true;
    backend.connectors = [];
    backend.flag = true;
    backend.reads = 0;
    backend.started = [];
    backend.userId = "user-a";
    assign.mockClear();
    vi.stubGlobal("location", { assign, pathname: "/chat/thread-1" });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("the sign-in notice above the composer", () => {
    it("names each connector that needs signing in, by what happened to it", async () => {
        backend.connectors = [NOTION, LINEAR];
        render(withClient(<ConnectorSignInNotice />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByText("Linear could not be reached")).toBeTruthy();
        expect(screen.getAllByRole("button")).toHaveLength(2);
    });

    it("starts the sign-in with the chat's own path as the way back, and leaves for the provider", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorSignInNotice />));

        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Notion" }));

        await waitFor(() => {
            expect(assign).toHaveBeenCalledWith("https://provider.example/authorize");
        });
        expect(backend.started).toStrictEqual([{ connectorSlug: "notion", returnTo: "/chat/thread-1" }]);
    });

    it("asks for no way back from a page that is not a chat", async () => {
        vi.stubGlobal("location", { assign, pathname: "/dashboard/settings" });
        backend.connectors = [NOTION];
        render(withClient(<ConnectorSignInNotice />));

        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Notion" }));

        await waitFor(() => {
            expect(backend.started).toStrictEqual([{ connectorSlug: "notion" }]);
        });
    });

    it("shows nothing, and reads nothing, while the rollout flag is off or first paint is not over", async () => {
        backend.connectors = [NOTION];
        backend.flag = false;

        const { container, rerender } = render(withClient(<ConnectorSignInNotice />));

        expect(container.textContent).toBe("");

        backend.flag = true;
        backend.afterFirstPaint = false;
        rerender(withClient(<ConnectorSignInNotice />));

        expect(container.textContent).toBe("");
        expect(backend.reads).toBe(0);
    });

    it("shows nothing when every connector is signed in", async () => {
        const { container } = render(withClient(<ConnectorSignInNotice />));

        await waitFor(() => {
            expect(backend.reads).toBe(1);
        });
        expect(container.textContent).toBe("");
    });
});

describe("the card under a reply", () => {
    it("offers to sign in to a connector the reply's run could not use, to the person it was written for", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
    });

    it("turns into a line that says it is signed in once the connector is no longer in the list", async () => {
        backend.connectors = [];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion is signed in again")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("reads the list again when it appears, so a connector the run has just signed out is not shown as signed in from an older read", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });

        // The composer's notice read the list while the connector was still usable, and the run signed it out since.
        const view = render(
            <QueryClientProvider client={client}>
                <ConnectorSignInNotice />
            </QueryClientProvider>,
        );

        await waitFor(() => {
            expect(backend.reads).toBe(1);
        });
        view.unmount();
        backend.connectors = [NOTION];

        render(
            <QueryClientProvider client={client}>
                <ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />
            </QueryClientProvider>,
        );

        expect(await screen.findByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
        expect(screen.queryByText("Notion is signed in again")).toBeNull();
    });

    it("is hidden while the rollout flag is off for the person, though the reply carries the note", async () => {
        backend.connectors = [NOTION];
        backend.flag = false;

        const { container } = render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(container.textContent).toBe("");
    });

    it("is shown to nobody but the person the reply was written for", async () => {
        backend.connectors = [NOTION];

        const { container } = render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-b" />));

        expect(container.textContent).toBe("");
    });

    it("says what the reply recorded for each connector, a failing one apart from a signed-out one", async () => {
        backend.connectors = [NOTION, LINEAR];
        render(withClient(<ConnectorStateCard parts={[NOTION, LINEAR]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByText("Linear could not be reached")).toBeTruthy();
    });
});
