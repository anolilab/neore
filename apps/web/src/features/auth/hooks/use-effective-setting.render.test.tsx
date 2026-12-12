/**
 * The hook behind the settings switches: the policy is the active organization's and is read for it only, a switch of
 * organization reads again, and a policy that cannot be read is reported rather than guessed at.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { FC, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useEffectiveSetting } from "./use-effective-setting";

const harness = vi.hoisted(() => {
    return {
        anonymous: false,
        fail: false,
        organizationError: null as Error | null,
        organizationId: null as string | null,
        organizationPending: false,
        refetchOrganization: vi.fn(),
        /** The organization the server says its answer is of; unset: the one asked for. */
        answeredFor: null as string | null,
        read: vi.fn(async (organizationId: string) => {
            return {
                organizationId: harness.answeredFor ?? organizationId,
                policy: { schemaVersion: 1 as const, settings: { memoryEnabled: { locked: true, value: organizationId === "org-a" } } },
                revision: 1,
                updatedAt: 1,
            };
        }),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return {
                data: harness.organizationId === null ? null : { id: harness.organizationId },
                error: harness.organizationError,
                isPending: harness.organizationPending,
                refetch: harness.refetchOrganization,
            };
        },
        useAuthSession: () => {
            return { data: { user: { id: "user-1", isAnonymous: harness.anonymous } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    organization_policy: {
                        getOrganizationPolicy: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        if (harness.fail) {
                                            throw new Error("The organization policy could not be read");
                                        }

                                        return await harness.read(harness.organizationId ?? "");
                                    },
                                    queryKey: ["getOrganizationPolicy", {}],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const wrapper =
    (client = new QueryClient({ defaultOptions: { queries: { retry: false } } })): FC<{ children: ReactNode }> =>
    ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

beforeEach(() => {
    harness.anonymous = false;
    harness.answeredFor = null;
    harness.fail = false;
    harness.organizationError = null;
    harness.organizationId = null;
    harness.organizationPending = false;
    harness.read.mockClear();
    harness.refetchOrganization.mockClear();
});

describe("useEffectiveSetting", () => {
    it("reads no policy without an active organization, and the stored value stands", () => {
        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        expect(result.current.value("memoryEnabled", false)).toBe(false);
        expect(result.current.unavailable).toBe(false);
        expect(harness.read).not.toHaveBeenCalled();
    });

    it("applies the active organization's lock, and reads again for another organization", async () => {
        harness.organizationId = "org-a";

        const { rerender, result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        await waitFor(() => {
            expect(result.current.locked("memoryEnabled")).toBe(true);
        });
        expect(result.current.value("memoryEnabled", false)).toBe(true);

        harness.organizationId = "org-b";
        rerender();

        await waitFor(() => {
            expect(result.current.value("memoryEnabled", true)).toBe(false);
        });
        expect(harness.read).toHaveBeenCalledTimes(2);
    });

    it("takes an answer for another organization than the one asked for as no answer, and applies none of its locks", async () => {
        harness.organizationId = "org-b";
        // The session moved to org-a on another tab: org-a's lock on memory (on) comes back for a page that is in org-b.
        harness.answeredFor = "org-a";

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper(client) });

        // The answer has arrived and is held by the query: what the hook makes of it is what is asserted.
        await waitFor(() => {
            expect(harness.read).toHaveBeenCalled();
            expect(client.isFetching()).toBe(0);
        });
        expect(result.current.pending).toBe(true);
        expect(result.current.readOnly("memoryEnabled")).toBe(true);
        expect(result.current.locked("memoryEnabled")).toBe(false);
        expect(result.current.value("memoryEnabled", false)).toBe(false);
    });

    it("asks the active-organization lookup to refresh when the answer names another organization, and not otherwise", async () => {
        harness.organizationId = "org-b";
        harness.answeredFor = "org-a";

        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

        renderHook(() => useEffectiveSetting(), { wrapper: wrapper(client) });

        await waitFor(() => {
            expect(harness.refetchOrganization).toHaveBeenCalledTimes(1);
        });

        harness.answeredFor = null;
        harness.refetchOrganization.mockClear();

        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        // The matching answer is rendered (its lock applies), and the lookup was not asked to refresh.
        await waitFor(() => {
            expect(result.current.locked("memoryEnabled")).toBe(true);
        });
        expect(harness.refetchOrganization).not.toHaveBeenCalled();
    });

    it("offers nothing for edit until the first answer arrives, then only what the policy does not lock", async () => {
        harness.organizationId = "org-a";

        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        expect(result.current.pending).toBe(true);
        expect(result.current.readOnly("threadSummariesEnabled")).toBe(true);

        await waitFor(() => {
            expect(result.current.pending).toBe(false);
        });
        expect(result.current.readOnly("memoryEnabled")).toBe(true);
        expect(result.current.readOnly("threadSummariesEnabled")).toBe(false);
    });

    it("offers nothing for edit while the member's workspace is still being looked up, or when the lookup failed", () => {
        harness.organizationPending = true;

        const { rerender, result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        expect(result.current.pending).toBe(true);
        expect(result.current.readOnly("memoryEnabled")).toBe(true);

        harness.organizationPending = false;
        harness.organizationError = new Error("no workspace");
        rerender();

        expect(result.current.pending).toBe(false);
        expect(result.current.unavailable).toBe(true);
        expect(result.current.readOnly("memoryEnabled")).toBe(true);
        expect(result.current.note("memoryEnabled")).toContain("could not be read");
    });

    it("does not make an anonymous visitor wait on a workspace lookup", () => {
        harness.anonymous = true;
        harness.organizationPending = true;

        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        expect(result.current.pending).toBe(false);
        expect(result.current.readOnly("memoryEnabled")).toBe(false);
    });

    it("reports a policy that cannot be read, and says so, instead of showing the stored value as what a run reads", async () => {
        harness.fail = true;
        harness.organizationId = "org-a";

        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        await waitFor(() => {
            expect(result.current.unavailable).toBe(true);
        });
        expect(result.current.note("memoryEnabled")).toContain("could not be read");
    });
});
