import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamNote, TeamNoteList } from "../lib/team-notes";
import ProjectTeamNotes from "./project-team-notes";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const backend = vi.hoisted(() => {
    return {
        calls: vi.fn(),
        // When set, a write stays on its way until this settles.
        gate: undefined as Promise<void> | undefined,
        reads: vi.fn(),
        grants: [] as { level: string; memberId: string; updatedAt: number; userId: string }[],
        list: null as unknown,
        // When set, the next write is refused with this.
        refuse: undefined as object | undefined,
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const query = (name: string, read: () => unknown) => {
        return {
            queryOptions: (args: unknown) => {
                return { queryFn: async () => structuredClone(read()), queryKey: [name, args] };
            },
        };
    };
    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return {
                    mutationFn: async (args: unknown) => {
                        backend.calls(name, args);
                        await backend.gate;

                        if (backend.refuse) {
                            throw backend.refuse;
                        }

                        return { id: "new", success: true };
                    },
                };
            },
        };
    };
    const writes = [
        "acceptNoteSuggestion",
        "createProjectDecision",
        "createProjectNote",
        "rejectNoteSuggestion",
        "retireProjectNote",
        "setMemberNoteLevel",
        "setTeamNotesEnabled",
        "suggestProjectNote",
        "updateProjectNote",
    ];

    return {
        useCRPC: () => {
            return {
                project_notes: {
                    functions: {
                        listMemberNoteLevels: query("listMemberNoteLevels", () => {
                            return { continueCursor: null, grants: backend.grants, isDone: true };
                        }),
                        listProjectNotes: query("listProjectNotes", () => {
                            backend.reads();

                            return backend.list;
                        }),
                        ...Object.fromEntries(writes.map((name) => [name, mutation(name)])),
                    },
                },
            };
        },
    };
});

vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: ({ error }: { error: Error }) => error.message };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "owner" } } };
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: {
                    organization: {
                        getFullOrganization: async () => {
                            return {
                                members: [
                                    { id: "member-owner", user: { email: "o@acme.test", name: "Owner" }, userId: "owner" },
                                    { id: "member-dorothy", user: { email: "d@acme.test", name: "Dorothy" }, userId: "dorothy" },
                                ],
                            };
                        },
                    },
                },
            };
        },
    };
});

const entry = (fields: Partial<TeamNote> & { id: string; title: string }): TeamNote => {
    return {
        authorLabel: "teammate",
        body: "Text",
        canAccept: false,
        canChange: false,
        canRetire: false,
        createdAt: 1,
        kind: "note",
        status: "active",
        superseded: false,
        updatedAt: 5,
        ...fields,
    };
};

const listOf = (level: TeamNoteList["level"], notes: TeamNote[], extra: Partial<TeamNoteList> = {}): TeamNoteList => {
    return { level, manage: false, notes, truncated: false, ...extra };
};

const renderPanel = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ProjectTeamNotes organizationId="org-1" projectId="project-1" />
        </QueryClientProvider>,
    );

const button = (name: string) => screen.queryByRole("button", { name });

beforeEach(() => {
    backend.calls.mockReset();
    backend.gate = undefined;
    backend.reads.mockReset();
    backend.grants = [];
    backend.refuse = undefined;
    backend.list = null;
});

describe("what each level sees", () => {
    it("shows nothing at all without access", async () => {
        renderPanel();

        // Once the read has answered, and not only while it loads.
        await waitFor(() => expect(backend.reads).toHaveBeenCalled());
        expect(screen.queryByRole("heading")).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows a reader the entries and offers nothing to change", async () => {
        backend.list = listOf("read", [entry({ id: "n1", title: "Use pnpm" })]);
        renderPanel();

        expect(await screen.findByRole("listitem", { name: "Use pnpm" })).toBeTruthy();
        expect(screen.queryAllByRole("button")).toHaveLength(0);
        expect(screen.queryByRole("switch")).toBeNull();
    });

    it("lets a suggester propose, and withdraw their own suggestion, but not review", async () => {
        backend.list = listOf("suggest", [
            entry({ id: "n1", title: "Use pnpm" }),
            entry({ authorLabel: "you", canChange: true, canRetire: true, id: "n2", status: "suggested", title: "Mine" }),
        ]);
        renderPanel();

        expect(await screen.findByRole("button", { name: "Suggest note" })).toBeTruthy();
        expect(button("Suggest a change: Use pnpm")).toBeTruthy();
        expect(button("Withdraw: Mine")).toBeTruthy();
        expect(button("Add note")).toBeNull();
        expect(button("Accept: Mine")).toBeNull();
        expect(button("Reject: Mine")).toBeNull();
    });

    it("lets an edit member accept with the versions on screen, and reject after asking", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", [
            entry({ id: "n1", title: "Old", updatedAt: 7 }),
            entry({ canAccept: true, id: "n2", status: "suggested", supersedesId: "n1", title: "Newer", updatedAt: 9 }),
        ]);
        renderPanel();

        await user.click(await screen.findByRole("button", { name: "Accept: Newer" }));
        expect(backend.calls).toHaveBeenLastCalledWith("acceptNoteSuggestion", {
            noteId: "n2",
            projectId: "project-1",
            replacedUpdatedAt: 7,
            updatedAt: 9,
        });

        await user.click(screen.getByRole("button", { name: "Reject: Newer" }));
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Reject" }));
        expect(backend.calls).toHaveBeenLastCalledWith("rejectNoteSuggestion", { noteId: "n2", projectId: "project-1" });
    });

    it("says why a reviewer's own change to another's entry cannot be accepted by them", async () => {
        backend.list = listOf("edit", [
            entry({ id: "n1", title: "Theirs" }),
            entry({ authorLabel: "you", canChange: true, canRetire: true, id: "n2", status: "suggested", supersedesId: "n1", title: "My change" }),
        ]);
        renderPanel();

        const mine = await screen.findByRole("listitem", { name: "My change" });

        expect(within(mine).getByText("Someone else has to accept your change.")).toBeTruthy();
        expect(button("Accept: My change")).toBeNull();
        expect(button("Reject: My change")).toBeNull();
    });
});

describe("the owner's sharing settings", () => {
    const owner = (enabled: boolean) => listOf("edit", [], { manage: true, settings: { defaultLevel: "read", enabled } });

    it("turns sharing on", async () => {
        const user = userEvent.setup();

        backend.list = owner(false);
        renderPanel();

        await user.click(await screen.findByRole("switch", { name: "Share with project members" }));
        expect(backend.calls).toHaveBeenLastCalledWith("setTeamNotesEnabled", { enabled: true, projectId: "project-1" });
    });

    it("sets a member's level from the keyboard, the owner not listed", async () => {
        const user = userEvent.setup();

        backend.list = owner(true);
        backend.grants = [{ level: "suggest", memberId: "member-dorothy", updatedAt: 1, userId: "dorothy" }];
        renderPanel();

        const select = await screen.findByRole("combobox", { name: "Dorothy" });

        expect(screen.queryByRole("combobox", { name: "Owner" })).toBeNull();
        expect(select.textContent).toContain("Read and suggest");

        select.focus();
        await user.keyboard("{Enter}");
        await screen.findByRole("listbox");
        await user.keyboard("{ArrowDown}{Enter}");

        await waitFor(() => expect(backend.calls).toHaveBeenLastCalledWith("setMemberNoteLevel", { level: "edit", projectId: "project-1", userId: "dorothy" }));

        // Picking the level already set writes nothing.
        backend.calls.mockClear();
        await waitFor(() => expect(select.hasAttribute("disabled")).toBe(false));
        select.focus();
        await user.keyboard("{Enter}");
        await screen.findByRole("listbox");
        await user.keyboard("{Enter}");

        await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
        expect(backend.calls).not.toHaveBeenCalled();
    });
});

describe("levels set before", () => {
    it("shows the default for a level set for an earlier membership of the same person", async () => {
        backend.list = listOf("edit", [], { manage: true, settings: { defaultLevel: "read", enabled: false } });
        backend.grants = [{ level: "hidden", memberId: "member-gone", updatedAt: 1, userId: "dorothy" }];
        renderPanel();

        const select = await screen.findByRole("combobox", { name: "Dorothy" });

        expect(select.textContent).toContain("Default (Read)");
    });
});

describe("what is being written", () => {
    const own = entry({ authorLabel: "you", canChange: true, canRetire: true, id: "n1", title: "Mine", updatedAt: 5 });

    it("is kept when another entry's form is asked for", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", [own]);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Add note" }));
        await user.type(screen.getByRole("textbox", { name: "Title" }), "Half written");
        await user.click(screen.getByRole("button", { name: "Edit: Mine" }));

        expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Title" }).value).toBe("Half written");
        expect(screen.getByRole("group", { name: "Add a note" })).toBeTruthy();
        expect(screen.getByText("Save or cancel your team note first.")).toBeTruthy();
    });

    it("says which field is too long instead of sending it", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", []);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Add note" }));
        await user.click(screen.getByRole("textbox", { name: "Title" }));
        await user.paste("x".repeat(101));
        await user.click(screen.getByRole("button", { name: "Add" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("The title is too long.");
        expect(screen.getByRole("textbox", { name: "Title" }).getAttribute("aria-invalid")).toBe("true");
        expect(backend.calls).not.toHaveBeenCalled();
    });

    it("sends an edit with the version it was opened on, and after a conflict the newer one", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", [own]);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Edit: Mine" }));

        backend.list = listOf("edit", [{ ...own, body: "Changed elsewhere.", updatedAt: 8 }]);
        backend.refuse = { code: "CONFLICT" };
        await user.click(screen.getByRole("button", { name: "Save" }));
        expect(backend.calls.mock.lastCall?.[1]).toMatchObject({ updatedAt: 5 });
        await screen.findByRole("alert");
        await screen.findByText("Changed elsewhere.");

        backend.refuse = undefined;
        await user.click(await screen.findByRole("button", { name: "Save" }));
        expect(backend.calls.mock.lastCall?.[1]).toMatchObject({ updatedAt: 8 });
    });

    it("is saved on its own once what it replaces is gone", async () => {
        const user = userEvent.setup();
        const theirs = entry({ id: "n2", title: "Theirs" });

        backend.list = listOf("suggest", [theirs]);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Suggest a change: Theirs" }));

        backend.list = listOf("suggest", []);
        backend.refuse = { code: "BAD_REQUEST", data: { code: "PROJECT_NOTE_BAD_SUPERSEDES" } };
        await user.click(screen.getByRole("button", { name: "Send suggestion" }));
        expect(await screen.findByText("The entry this replaces is no longer there. This will be saved on its own.")).toBeTruthy();

        backend.refuse = undefined;
        await user.click(screen.getByRole("button", { name: "Send suggestion" }));
        expect(backend.calls.mock.lastCall?.[1]).not.toHaveProperty("supersedesId");
        // Still says whose words it was filled from: they stay theirs for who may be sent them.
        expect(backend.calls.mock.lastCall?.[1]).toHaveProperty("startedFromId");
    });

    it("is sent once however often Save is pressed", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", []);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Add note" }));

        // Never answers: the write stays on its way for the rest of the test.
        backend.gate = new Promise<void>(() => {});
        await user.type(screen.getByRole("textbox", { name: "Title" }), "Once{Enter}{Enter}");
        await user.type(screen.getByRole("textbox", { name: "Title" }), " more{Enter}");

        // Nothing typed while it is on its way is taken in, only to be dropped with the form.
        expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Title" }).value).toBe("Once");
        expect(backend.calls).toHaveBeenCalledTimes(1);
    });
});

describe("writing an entry", () => {
    it("sends a decision with its reason and what it replaces", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", [entry({ authorLabel: "you", canRetire: true, id: "d1", kind: "decision", title: "Database", why: "Joins." })]);
        renderPanel();

        await user.click(await screen.findByRole("button", { name: "Replace: Database" }));

        const form = within(screen.getByRole("group", { name: "Add a decision" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus is the thing under test
        expect(document.activeElement).toBe(form.getByRole("textbox", { name: "Title" }));
        await user.clear(form.getByRole("textbox", { name: "What was decided" }));
        await user.type(form.getByRole("textbox", { name: "What was decided" }), "SQLite.");
        await user.click(form.getByRole("button", { name: "Add" }));

        expect(backend.calls).toHaveBeenLastCalledWith("createProjectDecision", {
            body: "SQLite.",
            projectId: "project-1",
            startedFromId: "d1",
            supersedesId: "d1",
            title: "Database",
            why: "Joins.",
        });
        await waitFor(() => expect(screen.queryByRole("group", { name: "Add a decision" })).toBeNull());
    });

    it("keeps the form and marks the field a save was refused for", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", []);
        backend.refuse = { code: "BAD_REQUEST", data: { code: "PROJECT_NOTE_SECRET", field: "body" } };
        renderPanel();

        await user.click(await screen.findByRole("button", { name: "Add note" }));
        await user.type(screen.getByRole("textbox", { name: "Title" }), "Token");
        await user.type(screen.getByRole("textbox", { name: "Note" }), "abc{Tab}");
        await user.click(screen.getByRole("button", { name: "Add" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("This looks like it holds a secret.");

        const body = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Note" });

        expect(body.getAttribute("aria-invalid")).toBe("true");
        expect(body.value).toBe("abc");
    });

    it("says the refusal and nothing else once access ended meanwhile", async () => {
        const user = userEvent.setup();

        backend.list = listOf("edit", [entry({ id: "n1", title: "Use pnpm" })]);
        renderPanel();
        await user.click(await screen.findByRole("button", { name: "Add note" }));
        await user.type(screen.getByRole("textbox", { name: "Title" }), "Late");

        backend.list = null;
        backend.refuse = { code: "NOT_FOUND" };
        await user.click(screen.getByRole("button", { name: "Add" }));

        await waitFor(() => expect(screen.queryByRole("heading", { name: "Team notes" })).toBeNull());
        expect(screen.getByRole("alert").textContent).toContain("You can no longer do that with these team notes.");
        expect(screen.queryByRole("listitem")).toBeNull();
        expect(screen.queryByRole("textbox")).toBeNull();
    });
});
