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
        /** The refresh of the organization lookup: it answers when `release` is called, as a request would. */
        refetchOrganization: vi.fn(),
        release: () => {},
        /** The space the server says its answer is of (`null`: the personal space); unset: the one asked for. */
        answeredFor: undefined as string | null | undefined,
        /** The answer holds no policy. */
        policyless: false,
        /** The stored policy no longer parses (the server answers `unreadable`, not an error). */
        unreadable: false,
        read: vi.fn(async (organizationId: string) => {
            const answeredFor = harness.answeredFor === undefined ? organizationId : harness.answeredFor;

            if (harness.unreadable) {
                return { organizationId: answeredFor, policy: null, revision: 4, unreadable: true as const, updatedAt: 1 };
            }

            if (harness.policyless) {
                return { organizationId: answeredFor, policy: null };
            }

            return {
                organizationId: answeredFor,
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

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

const wrapper =
    (client = newClient()): FC<{ children: ReactNode }> =>
    ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

/** Settles when the client's first query has an answer. Subscribe before rendering: it is the cache's own event, not a poll. */
const answered = async (client: QueryClient): Promise<void> =>
    await new Promise<void>((resolve) => {
        const unsubscribe = client.getQueryCache().subscribe((event) => {
            if (!(event.type === "updated" && event.action.type === "success")) {
                return;
            }

            unsubscribe();
            resolve();
        });
    });

/** Renders `count` switches (consumers of the hook) on one client and returns them once the answer is in and they have rendered it. */
const renderSwitches = async (count = 1) => {
    const client = newClient();
    const settled = answered(client);
    const { rerender, result } = renderHook(() => Array.from({ length: count }, () => useEffectiveSetting()), { wrapper: wrapper(client) });

    await settled;
    // The answer is in the cache: a render reads it from there, and runs the effects that follow from it.
    rerender();

    return result.current;
};

beforeEach(() => {
    harness.anonymous = false;
    harness.answeredFor = undefined;
    harness.policyless = false;
    harness.unreadable = false;
    harness.fail = false;
    harness.organizationError = null;
    harness.organizationId = null;
    harness.organizationPending = false;
    harness.read.mockClear();
    harness.refetchOrganization = vi.fn(
        async () =>
            await new Promise<void>((resolve) => {
                harness.release = resolve;
            }),
    );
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

    describe("an answer for another space than the page's, after another tab switched the session", () => {
        it.each([
            ["an organization with a policy", "org-a", false],
            ["an organization with none", "org-a", true],
            ["the personal space", null, true],
        ])("takes %s as no answer: nothing is applied and the switches stay read-only", async (_name, answeredFor, policyless) => {
            harness.organizationId = "org-b";
            harness.answeredFor = answeredFor;
            harness.policyless = policyless;

            const [switches] = await renderSwitches();

            expect(switches!.pending).toBe(true);
            expect(switches!.readOnly("memoryEnabled")).toBe(true);
            expect(switches!.locked("memoryEnabled")).toBe(false);
            expect(switches!.value("memoryEnabled", false)).toBe(false);
        });

        it("leaves the switches editable for an answer from the page's own organization that holds no policy", async () => {
            harness.organizationId = "org-b";
            harness.policyless = true;

            const [switches] = await renderSwitches();

            expect(switches!.pending).toBe(false);
            expect(switches!.readOnly("memoryEnabled")).toBe(false);
            expect(switches!.locked("memoryEnabled")).toBe(false);
        });

        it.each([
            ["another organization", "org-a"],
            ["the personal space", null],
        ])("asks the active-organization lookup to refresh when the answer names %s", async (_name, answeredFor) => {
            harness.organizationId = "org-b";
            harness.answeredFor = answeredFor;
            harness.policyless = answeredFor === null;

            await renderSwitches();

            expect(harness.refetchOrganization).toHaveBeenCalledTimes(1);
        });

        it("does not ask for a refresh for the page's own organization's answer", async () => {
            harness.organizationId = "org-a";

            const [switches] = await renderSwitches();

            // The matching answer is rendered (its lock applies), and the lookup was not asked to refresh.
            expect(switches!.locked("memoryEnabled")).toBe(true);
            expect(harness.refetchOrganization).not.toHaveBeenCalled();
        });

        it("joins one read of the policy and one refresh of the lookup for every switch that finds its answer stale", async () => {
            harness.organizationId = "org-b";
            harness.answeredFor = "org-a";

            await renderSwitches(2);

            expect(harness.read).toHaveBeenCalledTimes(1);
            expect(harness.refetchOrganization).toHaveBeenCalledTimes(1);

            harness.release();
        });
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

    it("treats a stored policy the server answers as unreadable as a policy that cannot be read, not as none", async () => {
        harness.unreadable = true;
        harness.organizationId = "org-a";

        const { result } = renderHook(() => useEffectiveSetting(), { wrapper: wrapper() });

        await waitFor(() => {
            expect(result.current.unavailable).toBe(true);
        });
        expect(result.current.readOnly("memoryEnabled")).toBe(true);
        expect(result.current.note("memoryEnabled")).toContain("could not be read");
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
