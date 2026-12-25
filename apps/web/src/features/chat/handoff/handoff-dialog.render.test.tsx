// @vitest-environment jsdom

/**
 * Taking a chat's files to another computer, with the real dialog: nothing is pushed before the click that names the list on screen, the list leaves the query
 * cache and is cleared in the backend, another repository can take the chat but not the files, and the row says how it goes.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        applyResult: { started: true } as Record<string, unknown>,
        calls: [] as [string, Record<string, unknown>][],
        client: undefined as unknown as {
            getQueryCache: () => { getAll: () => { queryKey: ReadonlyArray<unknown> }[] };
            invalidateQueries: () => Promise<void>;
        },
        devices: [] as unknown[],
        flag: true,
        plan: undefined as unknown,
        planStart: { callId: "call-1" } as Record<string, unknown>,
        session: {} as Record<string, unknown>,
        work: null as Record<string, unknown> | null,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message?: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values), message: String.raw({ raw: strings }, ...values) };
        },
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)),
    };
});
vi.mock("@neore/client-runtime", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@neore/client-runtime")>()), useUnlockProof: () => undefined };
});
vi.mock("@neore/backend/api", () => {
    return { api: { acp: { handoff: { applyHandoffWork: "apply", planHandoffWork: "ask" } }, chat: { agent_switch: { switchThreadAgent: "switch" } } } };
});
vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: ({ error }: { error: Error }) => error.message };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => harness.flag };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const mutation = (name: string, run: () => unknown) => {
        return {
            mutationOptions: () => {
                return {
                    mutationFn: async (args: Record<string, unknown>) => {
                        harness.calls.push([name, args]);

                        return run();
                    },
                };
            },
        };
    };
    const query = (name: string, read: () => unknown) => {
        return {
            queryKey: (args: unknown) => [name, args],
            queryOptions: (args: unknown) =>
                args === skipToken ? { queryFn: skipToken, queryKey: [name, "skip"] } : { queryFn: async () => read(), queryKey: [name, args] },
        };
    };
    const crpc = {
        acp: {
            functions: { getHostSession: query("session", () => harness.session) },
            handoff: {
                acknowledgeHandoffPlan: mutation("acknowledge", () => null),
                deleteHandoffBranch: mutation("delete", () => {
                    return { started: true };
                }),
                getHandoffPlan: query("plan", () => harness.plan),
                getHandoffWork: query("work", () => harness.work),
            },
        },
        devices: { functions: { listDevices: query("devices", () => harness.devices) } },
    };

    return {
        useCRPC: () => crpc,
        useLunoraActionOptions: (name: string) => {
            return {
                mutationFn: async (args: Record<string, unknown>) => {
                    harness.calls.push([name, args]);

                    return { apply: harness.applyResult, ask: harness.planStart }[name] ?? {};
                },
            };
        },
    };
});

const { default: HandoffDialog } = await import("./handoff-dialog");
const { default: HandoffBranch } = await import("./handoff-branch");

const TOKEN = "f".repeat(64);
const DESK = /Claude Code in neore on Desk/u;
const SHARED = /Codex in other on Desk/u;
const DELETE_FROM_LAPTOP = "Delete the branch from Laptop";

const counts = (fields: Record<string, number> = {}) => {
    return { changed: 0, deleted: 0, new: 0, ...fields };
};
const PLAN = {
    commits: 2,
    more: false,
    rows: [
        { change: "changed", fate: "copied", path: "src/orders/totals.ts" },
        { change: "new", fate: "stays", path: ".env", why: "secret" },
        { change: "new", fate: "stays", path: "notes.txt", why: "looks_secret" },
        { change: "new", fate: "stays", path: "dist", why: "ignored" },
    ],
    token: TOKEN,
    totals: { copied: counts({ changed: 1 }), stays: counts({ new: 3 }) },
    unnamed: 0,
};
const WORK = {
    branch: "neore/handoff/0a1b2c3d",
    commitsAhead: 2,
    deleteFrom: [
        { deviceId: "desk", name: "Desk" },
        { deviceId: "laptop", name: "Laptop" },
    ],
    deleting: false,
    fileCount: 1,
    id: "work_1",
    maybe: false,
    onRemote: true,
    requestId: "r",
    state: "fetched",
};

const called = (name: string) => harness.calls.filter(([call]) => call === name).map(([, args]) => args);

const show = (ui: React.ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    harness.client = client;

    return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
};

const alertText = async (): Promise<string | null> => {
    const alert = await screen.findByRole("alert");

    return alert.textContent;
};

/** Opens the dialog and picks the computer with the same repository. */
const pickDesk = async () => {
    const user = userEvent.setup();

    show(<HandoffDialog onOpenChange={() => {}} open threadId="thread_1" />);
    await user.click(await screen.findByRole("button", { name: DESK }));

    return user;
};

beforeEach(() => {
    harness.applyResult = { started: true };
    harness.calls = [];
    harness.flag = true;
    harness.plan = { plan: PLAN, state: "ready" };
    harness.planStart = { callId: "call-1" };
    harness.session = { deviceId: "laptop", folderId: "f1", status: "idle" };
    harness.work = null;
    harness.devices = [
        {
            _id: "laptop",
            acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", repoKey: "r1" }],
            lastSeenAt: Date.now(),
            name: "Laptop",
        },
        {
            _id: "desk",
            acpOffers: [
                { agentKey: "codex", agentLabel: "Codex", folderId: "f2", folderLabel: "other", repoKey: "r2" },
                { agentKey: "claude", agentLabel: "Claude Code", folderId: "f3", folderLabel: "neore", repoKey: "r1" },
            ],
            lastSeenAt: Date.now(),
            name: "Desk",
        },
    ];
});

describe("the dialog", () => {
    it("lists the other computers' agents with the same repository first, and asks no computer until one is picked", async () => {
        show(<HandoffDialog onOpenChange={() => {}} open threadId="thread_1" />);

        const items = within(await screen.findByRole("list", { name: "Agents on your other computers" })).getAllByRole("button");

        expect(items.map((item) => item.textContent)).toEqual(["Claude Code in neore on DeskSame repository", "Codex in other on DeskWithout the files"]);
        expect(harness.calls).toEqual([]);
    });

    it("shows what goes and what stays with why, and pushes only on the click, for the list on screen", async () => {
        const user = await pickDesk();
        const pushed = await screen.findByRole("list", { name: "Files that are pushed" });
        const stays = screen.getByRole("list", { name: "Items that stay on this computer" });

        expect(within(pushed).getAllByRole("listitem")).toHaveLength(1);
        expect(within(stays).getByText("Looks like a credential")).toBeTruthy();
        expect(within(stays).getByText("Holds text that looks like a secret")).toBeTruthy();
        expect(screen.getByText("1 changed file and 2 local commits will be pushed to a new branch", { exact: false })).toBeTruthy();
        expect(screen.getByText("No git hooks run", { exact: false })).toBeTruthy();

        // The paths are on screen and nowhere else.
        await waitFor(() => expect(called("acknowledge")).toEqual([{ callId: "call-1", threadId: "thread_1" }]));
        expect(
            harness.client
                .getQueryCache()
                .getAll()
                .map((entry) => entry.queryKey),
        ).not.toContainEqual(["plan", { callId: "call-1", threadId: "thread_1" }]);
        expect(called("apply")).toEqual([]);

        await user.dblClick(screen.getByRole("button", { name: "Push and continue" }));
        expect(await screen.findByText("Saving your files to the remote…")).toBeTruthy();
        expect(screen.queryByText("totals.ts")).toBeNull();
        expect(called("apply")).toEqual([
            { requestId: expect.any(String), target: { agentKey: "claude", folderId: "f3", hostId: "desk" }, threadId: "thread_1", token: TOKEN },
        ]);
        expect(called("switch")).toEqual([]);
    });

    it("follows its own row to the end", async () => {
        const user = await pickDesk();

        await user.click(await screen.findByRole("button", { name: "Push and continue" }));

        const requestId = await waitFor(() => called("apply")[0]?.requestId as string);

        harness.work = { ...WORK, requestId, state: "captured" };
        await harness.client.invalidateQueries();
        expect(await screen.findByText("Your files are saved. Waiting for the agent on Desk", { exact: false })).toBeTruthy();

        harness.session = { deviceId: "desk", status: "ended", worktree: { reason: "the handoff branch is not on the remote", state: "failed" } };
        await harness.client.invalidateQueries();
        expect(await screen.findByText("The branch with this chat's work is not on the remote any more.")).toBeTruthy();

        harness.work = { ...WORK, requestId, state: "fetched" };
        await harness.client.invalidateQueries();
        expect(await screen.findByText("This chat now runs on Desk", { exact: false })).toBeTruthy();
    });

    it("says why when the files cannot go, and can go on without them", async () => {
        harness.plan = { reason: "secret_in_commits", state: "failed" };

        const user = await pickDesk();

        expect(await alertText()).toContain("A local commit holds something that looks like a credential");
        await user.click(screen.getByRole("button", { name: "Continue without the files" }));
        await waitFor(() =>
            expect(called("switch")).toEqual([
                { clientId: expect.any(String), target: { agentKey: "claude", folderId: "f3", hostId: "desk", kind: "host" }, threadId: "thread_1" },
            ]),
        );
        expect(called("apply")).toEqual([]);
    });

    it("asks no computer for another repository's files, and says so for a folder with nothing to take", async () => {
        const user = userEvent.setup();
        const { unmount } = show(<HandoffDialog onOpenChange={() => {}} open threadId="thread_1" />);

        await user.click(await screen.findByRole("button", { name: SHARED }));
        expect(await alertText()).toContain("is not the same repository");
        expect(screen.getByRole("button", { name: "Continue without the files" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(called("ask")).toEqual([]);
        unmount();

        harness.plan = { plan: { ...PLAN, commits: 0, rows: [], totals: { copied: counts(), stays: counts() } }, state: "ready" };
        await pickDesk();
        expect(await screen.findByText("There is nothing to take along", { exact: false })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Push and continue" })).toBeNull();
    });
});

describe("the branch's chip", () => {
    it("shows the branch while it is on the remote, and deletes it only from the computer that is clicked", async () => {
        const user = userEvent.setup();

        harness.work = WORK;
        show(<HandoffBranch threadId="thread_1" />);

        await user.click(await screen.findByRole("button", { name: "Saved work: neore/handoff/0a1b2c3d" }));
        expect(await screen.findByText("neore/handoff/0a1b2c3d")).toBeTruthy();
        expect(called("delete")).toEqual([]);
        await user.click(screen.getByRole("button", { name: DELETE_FROM_LAPTOP }));
        await waitFor(() => expect(called("delete")).toEqual([{ deviceId: "laptop", threadId: "thread_1", workId: "work_1" }]));
    });

    it("says why a delete was refused", async () => {
        const user = userEvent.setup();

        harness.work = { ...WORK, deleteReason: "branch_changed" };
        show(<HandoffBranch threadId="thread_1" />);
        await user.click(await screen.findByRole("button", { name: "Saved work: neore/handoff/0a1b2c3d" }));
        expect(await alertText()).toContain("Somebody pushed to the branch after your work was saved");
    });

    it("says a branch may be there when nobody heard the end of its push, and still offers to delete it", async () => {
        const user = userEvent.setup();

        harness.work = { ...WORK, maybe: true, reason: "push_unknown", state: "failed" };
        show(<HandoffBranch threadId="thread_1" />);
        await user.click(await screen.findByRole("button", { name: "Saved work: neore/handoff/0a1b2c3d" }));
        expect(await screen.findByText("This chat's work may be on a branch of the remote")).toBeTruthy();
        expect(screen.getByRole("button", { name: DELETE_FROM_LAPTOP })).toBeTruthy();
    });

    it("can still delete a branch with the flag off", async () => {
        harness.flag = false;
        harness.work = WORK;
        show(<HandoffBranch threadId="thread_1" />);

        expect(await screen.findByRole("button", { name: "Saved work: neore/handoff/0a1b2c3d" })).toBeTruthy();
    });

    it("shows nothing for a branch that is gone", async () => {
        harness.work = { ...WORK, onRemote: false, state: "planned" };

        show(<HandoffBranch threadId="thread_1" />);

        await waitFor(() => expect(harness.client.getQueryCache().getAll()[0]?.queryKey).toEqual(["work", { threadId: "thread_1" }]));
        expect(screen.queryByRole("button")).toBeNull();
    });
});
