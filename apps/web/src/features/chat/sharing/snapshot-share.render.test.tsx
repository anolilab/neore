// @vitest-environment jsdom

/**
 * The snapshot section of the share dialog: the audience it shows is the audience it submits, a refused create reads the chat again
 * (the cached review would hold the digest the server just refused), and a copy the browser refuses is said, not swallowed.
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
    return {
        create: vi.fn(),
        list: vi.fn(),
        organizations: [] as { id: string; name: string }[],
        preview: vi.fn(),
        toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: mocks.toast };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthOrganizationList: () => {
            return { data: mocks.organizations };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    snapshots: {
                        createSnapshot: {
                            mutationOptions: (options: Record<string, unknown>) => {
                                return { ...options, mutationFn: mocks.create };
                            },
                        },
                        listSnapshots: {
                            queryKey: () => ["list"],
                            // As the cRPC shim builds a non-live query: fetched once, then never stale.
                            queryOptions: () => {
                                return { queryFn: async () => await mocks.list(), queryKey: ["list"], staleTime: Infinity };
                            },
                        },
                        previewSnapshot: {
                            // As the cRPC shim builds it: the review is kept for good, so only a refetch reads it again.
                            queryOptions: (args: unknown) =>
                                args === skipToken
                                    ? { queryFn: skipToken, queryKey: ["preview", "idle"] }
                                    : { queryFn: async () => await mocks.preview(args), queryKey: ["preview", args], staleTime: Infinity },
                        },
                        revokeSnapshot: {
                            mutationOptions: (options: Record<string, unknown>) => {
                                return { ...options, mutationFn: async () => null };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: SnapshotShare } = await import("./snapshot-share");

/** The link the create mock hands back (`tok`), as the read-only box shows it. */
const CREATED_LINK_RE = /\/snapshot\/tok$/u;

const draftOf = (overrides: Record<string, unknown> = {}) => {
    return { canUseOrganization: true, digest: "digest-1", messages: [{ parts: [{ text: "hello", type: "text" }], role: "user" }], ...overrides };
};

const renderShare = (client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } })) =>
    render(
        <QueryClientProvider client={client}>
            <SnapshotShare threadId="thread-1" />
        </QueryClientProvider>,
    );

const review = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Share a snapshot link" }));
    await screen.findByRole("button", { name: "Create link" });
};

beforeEach(() => {
    mocks.create.mockReset();
    mocks.preview.mockReset();
    mocks.preview.mockResolvedValue(draftOf());
    mocks.list.mockReset();
    mocks.list.mockResolvedValue([]);
    mocks.organizations = [];
    Object.values(mocks.toast).forEach((function_) => function_.mockReset());
});

describe("SnapshotShare", () => {
    it("holds Create, and never widens to everyone, when the organization stops being offered after it was chosen", async () => {
        const user = userEvent.setup();

        // The organization is offered without tool details and not with them: choosing it, then changing the review, withdraws it.
        mocks.preview.mockImplementation(async (args: { includeToolDetails: boolean }) => draftOf({ canUseOrganization: !args.includeToolDetails }));
        mocks.create.mockResolvedValue({ expiresAt: 1, id: "s1", token: "tok" });
        renderShare();
        await review();

        await user.click(screen.getAllByRole("radio")[1] as HTMLElement);
        await waitFor(() => {
            expect(screen.getAllByRole("radio")[1]?.getAttribute("aria-checked")).toBe("true");
        });
        await user.click(screen.getByRole("checkbox", { name: "Include tool details" }));

        await waitFor(() => {
            expect(screen.getByText("This chat is not in an organization you belong to.")).toBeTruthy();
        });

        const createButton = screen.getByRole("button", { name: "Create link" });

        expect((createButton as HTMLButtonElement).disabled).toBe(true);
        await user.click(createButton);
        expect(mocks.create).not.toHaveBeenCalled();

        // Choosing everyone is the person's own act, and then it goes.
        await user.click(screen.getAllByRole("radio")[0] as HTMLElement);
        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement).disabled).toBe(false);
        });
        await user.click(screen.getByRole("button", { name: "Create link" }));

        await waitFor(() => {
            expect(mocks.create).toHaveBeenCalled();
        });
        expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ audience: "anyone", includeToolDetails: true });
    });

    it("reads the chat again after a refused create, so the next one carries the new digest", async () => {
        const user = userEvent.setup();

        mocks.preview.mockResolvedValueOnce(draftOf({ digest: "stale" })).mockResolvedValue(draftOf({ digest: "fresh" }));
        mocks.create.mockRejectedValueOnce({ code: "CONFLICT" }).mockResolvedValue({ expiresAt: 1, id: "s1", token: "tok" });
        renderShare();
        await review();

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.toast.error).toHaveBeenCalledWith("This chat changed since you reviewed it. Review it again.");
        });
        await waitFor(() => {
            expect(mocks.preview).toHaveBeenCalledTimes(2);
        });
        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement).disabled).toBe(false);
        });

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.create).toHaveBeenCalledTimes(2);
        });
        expect(mocks.create.mock.calls.map(([args]) => (args as { digest: string }).digest)).toEqual(["stale", "fresh"]);
    });

    it("says a create that lost a race for a place can be tried again, and not that the chat changed or that the links are full", async () => {
        const user = userEvent.setup();

        mocks.preview.mockResolvedValue(draftOf({ digest: "d1" }));
        mocks.create.mockRejectedValueOnce({ code: "CONFLICT", data: { code: "SNAPSHOT_BUSY" } });
        renderShare();
        await review();

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.toast.error).toHaveBeenCalledWith("Another snapshot link was being made at the same time. Try again.");
        });
        expect(mocks.toast.error).not.toHaveBeenCalledWith("This chat changed since you reviewed it. Review it again.");
        expect(mocks.toast.error).not.toHaveBeenCalledWith("You have too many snapshot links. Revoke one first.");
    });

    it("holds Create while the replacement review loads after a refused create, so the refused digest is never sent again", async () => {
        const user = userEvent.setup();

        let release: (draft: ReturnType<typeof draftOf>) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this project predates Promise.withResolvers
        const replacement = new Promise<ReturnType<typeof draftOf>>((resolve) => {
            release = resolve;
        });

        mocks.preview.mockResolvedValueOnce(draftOf({ digest: "stale" })).mockImplementationOnce(async () => await replacement);
        mocks.create.mockRejectedValueOnce({ code: "CONFLICT" }).mockResolvedValue({ expiresAt: 1, id: "s1", token: "tok" });
        renderShare();
        await review();

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.preview).toHaveBeenCalledTimes(2);
        });
        await waitFor(() => {
            expect(mocks.toast.error).toHaveBeenCalled();
        });

        // The mutation has settled and the old digest is still on screen: Create stays held.
        const held = screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement;

        expect(held.disabled).toBe(true);
        await user.click(held);
        expect(mocks.create).toHaveBeenCalledTimes(1);

        release(draftOf({ digest: "fresh" }));
        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement).disabled).toBe(false);
        });
        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.create).toHaveBeenCalledTimes(2);
        });
        expect((mocks.create.mock.calls[1]?.[0] as { digest: string }).digest).toBe("fresh");
    });

    it("keeps Create held when the replacement review fails to load after a refused create", async () => {
        const user = userEvent.setup();

        mocks.preview.mockResolvedValueOnce(draftOf({ digest: "stale" })).mockRejectedValueOnce(new Error("offline"));
        mocks.create.mockRejectedValueOnce({ code: "CONFLICT" });
        renderShare();
        await review();

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await screen.findByText("The preview could not be loaded. Try again.");

        // A failed refetch keeps the refused review in the cache: it must not be creatable from.
        const held = screen.getByRole("button", { name: "Create link" }) as HTMLButtonElement;

        expect(held.disabled).toBe(true);
        await user.click(held);
        expect(mocks.create).toHaveBeenCalledTimes(1);
    });

    it("says so when the browser refuses a manual copy, as it does for the automatic one", async () => {
        const user = userEvent.setup();

        const writeText = vi.fn().mockRejectedValue(new Error("denied"));

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        mocks.create.mockResolvedValue({ expiresAt: 1, id: "s1", token: "tok" });
        renderShare();
        await review();

        await user.click(screen.getByRole("button", { name: "Create link" }));
        await waitFor(() => {
            expect(mocks.toast.info).toHaveBeenCalledTimes(1);
        });

        await user.click(screen.getByRole("button", { name: "Copy" }));
        await waitFor(() => {
            expect(mocks.toast.info).toHaveBeenCalledTimes(2);
        });
        expect(mocks.toast.info).toHaveBeenLastCalledWith("Could not copy automatically. Copy the snapshot link below.");
    });

    describe("after a link was made", () => {
        const row = (id: string, title: string) => {
            return { audience: "anyone", createdAt: 1, expiresAt: 2, id, includesToolDetails: false, messageCount: 1, threadId: "t", title };
        };

        const createLink = async (client?: QueryClient) => {
            Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
            mocks.create.mockResolvedValue({ expiresAt: 1, id: "s1", token: "tok" });
            renderShare(client);
            await review();
            fireEvent.click(screen.getByRole("button", { name: "Create link" }));
            await screen.findByDisplayValue(CREATED_LINK_RE);
        };

        it("stops offering to copy the link once that snapshot is revoked", async () => {
            const user = userEvent.setup();

            mocks.list.mockResolvedValue([row("s1", "First")]);
            await createLink();
            expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();

            await user.click(await screen.findByRole("button", { name: "Revoke the snapshot link of First" }));

            await waitFor(() => {
                expect(mocks.toast.success).toHaveBeenCalledWith("Snapshot link revoked");
            });
            expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
            expect(screen.queryByDisplayValue(CREATED_LINK_RE)).toBeNull();
        });

        it("keeps offering to copy the link when another snapshot is revoked", async () => {
            const user = userEvent.setup();

            mocks.list.mockResolvedValue([row("s1", "First"), row("s2", "Second")]);
            await createLink();

            await user.click(await screen.findByRole("button", { name: "Revoke the snapshot link of Second" }));

            await waitFor(() => {
                expect(mocks.toast.success).toHaveBeenCalledWith("Snapshot link revoked");
            });
            expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
            expect(screen.getByDisplayValue(CREATED_LINK_RE)).toBeTruthy();
        });

        it("stops offering to copy the link once the list no longer holds it (revoked in another tab, or expired), and not while the list loads", async () => {
            const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
            let finishRead: (rows: ReturnType<typeof row>[]) => void = () => {};

            mocks.list.mockResolvedValue([row("s1", "First")]);
            await createLink(client);
            await screen.findByRole("button", { name: "Revoke the snapshot link of First" });

            // The next read is slow: the list on screen is still the old one, and it must not be taken for the answer.
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this project predates Promise.withResolvers
            const slowRead = new Promise<ReturnType<typeof row>[]>((resolve) => {
                finishRead = resolve;
            });

            mocks.list.mockImplementation(async () => await slowRead);
            void client.invalidateQueries({ queryKey: ["list"] });
            await waitFor(() => {
                expect(client.isFetching({ queryKey: ["list"] })).toBe(1);
            });
            expect(screen.getByDisplayValue(CREATED_LINK_RE)).toBeTruthy();

            // The read finishes without the link: it was revoked elsewhere.
            finishRead([]);
            await waitFor(() => {
                expect(screen.queryByDisplayValue(CREATED_LINK_RE)).toBeNull();
            });
            expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
        });

        it("keeps offering to copy the link when the list read after it was made does not hold it yet, or fails", async () => {
            const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

            // The list the link was made against does not hold it: nothing says it is gone.
            mocks.list.mockResolvedValue([]);
            await createLink(client);
            await waitFor(() => {
                expect(client.isFetching({ queryKey: ["list"] })).toBe(0);
            });
            expect(screen.getByDisplayValue(CREATED_LINK_RE)).toBeTruthy();

            // A read that fails leaves the link as it is, too.
            mocks.list.mockRejectedValue(new Error("network down"));
            await client.invalidateQueries({ queryKey: ["list"] });
            expect(screen.getByDisplayValue(CREATED_LINK_RE)).toBeTruthy();
        });
    });

    it("says the links could not be loaded, with a retry, rather than showing no links", async () => {
        const user = userEvent.setup();

        mocks.list.mockRejectedValueOnce(new Error("network down"));
        mocks.list.mockResolvedValue([
            { audience: "anyone", createdAt: 1, expiresAt: 2, id: "s1", includesToolDetails: false, messageCount: 1, threadId: "t", title: "My chat" },
        ]);
        renderShare();

        await screen.findByText("Your snapshot links could not be loaded.");
        expect(screen.queryByText("Your snapshot links")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Try again" }));

        await screen.findByText("My chat");
        expect(screen.queryByText("Your snapshot links could not be loaded.")).toBeNull();
    });

    it("reads the links again when the panel is reopened, so a link made or revoked in another tab shows", async () => {
        const client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
        const link = {
            audience: "anyone",
            createdAt: 1,
            expiresAt: 2,
            id: "s1",
            includesToolDetails: false,
            messageCount: 1,
            threadId: "t",
            title: "Made elsewhere",
        };

        const view = renderShare(client);

        await waitFor(() => {
            expect(client.getQueryState(["list"])?.status).toBe("success");
        });
        view.unmount();
        expect(mocks.list).toHaveBeenCalledTimes(1);

        // Another tab made a link while this panel was closed: the cached (never stale) list is the old one.
        mocks.list.mockResolvedValue([link]);
        renderShare(client);

        await screen.findByText("Made elsewhere");
        expect(mocks.list).toHaveBeenCalledTimes(2);
    });

    it("names the organization the review was made for, not whichever the chat belongs to by now", async () => {
        mocks.organizations = [
            { id: "org-a", name: "Alpha" },
            { id: "org-b", name: "Beta" },
        ];
        mocks.preview.mockResolvedValue(draftOf({ organizationId: "org-a" }));
        renderShare();
        await review();

        expect(screen.getByText("Only people signed in to Alpha")).toBeTruthy();
        expect(screen.queryByText("Only people signed in to Beta")).toBeNull();
    });

    it("says the preview could not be loaded, not that the chat cannot be shared, when the call fails without an answer", async () => {
        const user = userEvent.setup();

        mocks.preview.mockRejectedValueOnce(new Error("network down"));
        renderShare();
        await user.click(screen.getByRole("button", { name: "Share a snapshot link" }));

        await screen.findByText("The preview could not be loaded. Try again.");
        expect(screen.queryByText("This chat cannot be shared as a snapshot.")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Try again" }));

        await screen.findByRole("button", { name: "Create link" });
    });

    it("keeps saying the chat cannot be shared when the backend refused the preview", async () => {
        const user = userEvent.setup();

        mocks.preview.mockRejectedValue(Object.assign(new Error("refused"), { data: { code: "SNAPSHOT_NOT_SHAREABLE" } }));
        renderShare();
        await user.click(screen.getByRole("button", { name: "Share a snapshot link" }));

        await screen.findByText("This chat cannot be shared as a snapshot.");
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });
});
