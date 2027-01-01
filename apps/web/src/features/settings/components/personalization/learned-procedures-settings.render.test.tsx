/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what the focus tests assert */
// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LearnedProcedure } from "./learned-procedures-model";

const harness = vi.hoisted(() => {
    return {
        archived: [] as unknown[],
        active: [] as unknown[],
        bots: [{ _id: "bot-1", name: "Docs helper" }] as unknown[],
        calls: [] as { args: unknown; name: string }[],
        failWith: undefined as Error | undefined,
        impersonation: "self" as "impersonating" | "self" | "unknown",
        /** While set, a change waits for it before it answers. */
        gate: undefined as Promise<void> | undefined,
        /** While set, a read of the procedure lists waits for it before it answers. */
        readGate: undefined as Promise<void> | undefined,
        /** While set, a read of the procedure lists fails. */
        readFails: false,
        /** While set, archiving, bringing back and deleting take the row out of the lists the next read returns. */
        removesRows: false,
        refuseEnable: undefined as Error | undefined,
        settings: { learnedSkillsEnabled: true, memoryEnabled: true } as { learnedSkillsEnabled?: boolean; memoryEnabled?: boolean } | undefined,
        updates: [] as unknown[],
    };
});

const toast = vi.hoisted(() => {
    return { error: vi.fn(), success: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: (value: Date) => new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(value) },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => harness.impersonation !== "self", useImpersonationState: () => harness.impersonation };
});

// What the active organization's policy makes of a setting; none unless a test sets one.
const policy = vi.hoisted(() => {
    return { locked: new Set<string>(), overrides: {} as Record<string, boolean>, unavailable: false };
});

vi.mock("@/features/auth/hooks/use-effective-setting", () => {
    return {
        useEffectiveSetting: () => {
            return {
                locked: (key: string) => policy.locked.has(key),
                readOnly: (key: string) => policy.locked.has(key) || policy.unavailable,
                note: (key: string) => (policy.locked.has(key) ? "Managed by your organization." : undefined),
                unavailable: policy.unavailable,
                value: (key: string, stored: boolean | undefined) => policy.overrides[key] ?? stored,
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return {
                updateExact: async (patch: unknown) => {
                    harness.updates.push(patch);

                    if (harness.refuseEnable) {
                        throw harness.refuseEnable;
                    }
                },
                // A patch rebuilt from the cache at its turn: recorded apart, so a switch that sends one is caught.
                updateLatest: async (build: () => unknown) => {
                    harness.updates.push({ rebuiltFromCache: build() });
                },
            };
        },
        useUserSettings: () => {
            return { data: harness.settings };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, read: (args: { status?: string }) => unknown) => {
        return {
            queryKey: (args: unknown) => [key, args],
            queryOptions: (args: { projectId?: string; status?: string }, _options?: { live: boolean }) => {
                return { queryFn: async () => read(args), queryKey: [key, args] };
            },
        };
    };
    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return {
                    mutationFn: async (args: unknown) => {
                        harness.calls.push({ args, name });
                        await harness.gate;

                        if (harness.failWith) {
                            throw harness.failWith;
                        }

                        if (name === "update") {
                            const { id, ...fields } = args as { id: string };

                            harness.active = harness.active.map((row) =>
                                (row as { _id: string })._id === id ? { ...(row as Record<string, string>), ...fields } : row,
                            );
                        }

                        if (harness.removesRows && name !== "update") {
                            const { id } = args as { id: string };

                            harness.active = harness.active.filter((row) => (row as { _id: string })._id !== id);
                            harness.archived = harness.archived.filter((row) => (row as { _id: string })._id !== id);
                        }

                        return null;
                    },
                };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                bots: { functions: { listBots: query("bots", () => harness.bots) } },
                projects: {
                    functions: {
                        getProject: query("project", (args) => ((args as { projectId?: string }).projectId === "project-1" ? { title: "Website" } : null)),
                    },
                },
                skills: {
                    learned_functions: {
                        archiveLearnedSkill: mutation("archive"),
                        bringBackLearnedSkill: mutation("bringBack"),
                        deleteLearnedSkill: mutation("delete"),
                        listLearnedSkills: {
                            ...query("learned", () => null),
                            queryOptions: (args: { status?: string }, _options?: { live: boolean }) => {
                                return {
                                    queryFn: async () => {
                                        await harness.readGate;

                                        if (harness.readFails) {
                                            throw new Error("The list could not be read");
                                        }

                                        return args.status === "active" ? harness.active : harness.archived;
                                    },
                                    queryKey: ["learned", args],
                                };
                            },
                        },
                        updateLearnedSkill: mutation("update"),
                    },
                },
            };
        },
    };
});

const { default: LearnedProceduresSettings } = await import("./learned-procedures-settings");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 5);

const procedure = (id: string, overrides: Partial<LearnedProcedure> = {}): LearnedProcedure =>
    ({
        _id: id,
        createdAt: NOW - 10 * DAY,
        lastUsedAt: NOW - DAY,
        status: "active",
        steps: `Steps of ${id}`,
        title: `Procedure ${id}`,
        updatedAt: NOW - DAY,
        useCount: 1,
        whenToUse: `When ${id} applies`,
        ...overrides,
    }) as LearnedProcedure;

const renderCard = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <LearnedProceduresSettings />
        </QueryClientProvider>,
    );

    return { client };
};

const SAVING_LOCKS = /Saving locks this procedure/;
const NOT_LOCKED = /saving changes the text without locking it/;
const STOPPED = /Capture has stopped here: all 20 procedures/;
const ACCOUNT_STOPPED = /Capture has stopped: all 200 of your procedures/;
const NEEDS_MEMORY = /This needs memory, which is off/;
const OWNER_EDITED = /Its owner edited this procedure/;

/** A row action's disabled state: kept focusable while disabled, it says so through `aria-disabled`. */
const isDisabled = (button: HTMLElement): boolean => (button as HTMLButtonElement).disabled || button.getAttribute("aria-disabled") === "true";

/** The list item whose text holds the title: its own buttons are what the row's actions are found by. */
const rowOf = async (title: string): Promise<HTMLElement> => {
    await screen.findByText(title);

    return screen.getAllByRole("listitem").find((item) => item.textContent?.includes(title)) as HTMLElement;
};

describe("LearnedProceduresSettings", () => {
    beforeEach(() => {
        policy.overrides = {};
        policy.locked = new Set();
        policy.unavailable = false;
        // A dialog's scroll area watches its size with a ResizeObserver and reads getAnimations; jsdom has neither.
        Element.prototype.getAnimations = () => [];
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
        harness.active = [];
        harness.archived = [];
        harness.calls = [];
        harness.failWith = undefined;
        harness.gate = undefined;
        harness.readGate = undefined;
        harness.readFails = false;
        harness.impersonation = "self";
        harness.removesRows = false;
        harness.refuseEnable = undefined;
        harness.settings = { learnedSkillsEnabled: true, memoryEnabled: true };
        harness.updates = [];
        toast.error.mockClear();
        toast.success.mockClear();
    });

    it("says there are none yet", async () => {
        renderCard();

        expect(await screen.findByText("No learned procedures yet.")).toBeTruthy();
    });

    it("groups rows by scope, names the bot and project, and labels an unreadable one neutrally", async () => {
        harness.active = [
            procedure("own"),
            procedure("bot", { botId: "bot-1" as never }),
            procedure("project", { projectId: "project-1" as never }),
            procedure("gone", { botId: "bot-gone" as never }),
            procedure("lost", { projectId: "project-gone" as never }),
        ];
        renderCard();

        await screen.findByText("Procedure own");

        expect(await screen.findByRole("heading", { name: "Bot · Docs helper" })).toBeTruthy();
        expect(await screen.findByRole("heading", { name: "Project · Website" })).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Your own" })).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Bot · A bot" })).toBeTruthy();
        expect(screen.getByRole("heading", { name: "Project · A project" })).toBeTruthy();
        expect(screen.getAllByText("Last used Nov 4, 2026")).toHaveLength(5);
    });

    it("shows a lock badge only on a locked row", async () => {
        harness.active = [procedure("a", { lockedAt: NOW }), procedure("b")];
        renderCard();

        expect(within(await rowOf("Procedure a")).getByText("Locked")).toBeTruthy();
        expect(within(await rowOf("Procedure b")).queryByText("Locked")).toBeNull();
    });

    it("reads the steps in a read-only view dialog", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        renderCard();

        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "View steps" }));

        const dialog = await screen.findByRole("dialog", { name: "Procedure a" });

        expect(within(dialog).getByText("Steps of a")).toBeTruthy();
        expect(within(dialog).queryByRole("textbox")).toBeNull();
    });

    it("saves an edit through the mutation and says it locks the row", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        renderCard();

        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Edit" }));

        const dialog = await screen.findByRole("dialog");

        expect(within(dialog).getByText(SAVING_LOCKS)).toBeTruthy();

        const save = within(dialog).getByRole("button", { name: "Save" });

        expect((save as HTMLButtonElement).disabled).toBe(true);

        await user.clear(within(dialog).getByLabelText("Title"));
        await user.type(within(dialog).getByLabelText("Title"), "Renamed");
        await user.click(save);

        await waitFor(() =>
            expect(harness.calls).toEqual([{ args: { id: "a", steps: "Steps of a", title: "Renamed", whenToUse: "When a applies" }, name: "update" }]),
        );
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Procedure saved and locked"));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("closes the edit dialog only once the list shows the save, so a quick re-edit starts from the saved text", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        renderCard();

        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Edit" }));

        const dialog = await screen.findByRole("dialog");
        let release: () => void = () => {};

        // The project's TypeScript lib has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        harness.readGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await user.clear(within(dialog).getByLabelText("Title"));
        await user.type(within(dialog).getByLabelText("Title"), "Renamed");
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Procedure saved and locked"));

        // Saved, but the list has not been read again: the row still holds the old title, so the dialog stays.
        expect(screen.getByRole("dialog")).toBe(dialog);

        release();
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

        await user.click(within(await rowOf("Renamed")).getByRole("button", { name: "Edit" }));

        expect((within(await screen.findByRole("dialog")).getByLabelText("Title") as HTMLInputElement).value).toBe("Renamed");
    });

    it("holds the row actions while the list's last read failed, beside the error and its retry", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a"), procedure("b")];
        harness.removesRows = true;
        renderCard();

        const row = await rowOf("Procedure b");

        harness.readFails = true;
        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Archive" }));
        await screen.findByText("Learned procedures could not be loaded.");

        // The rows shown are from before the change: none of them can be edited, archived or deleted until a read succeeds.
        for (const name of ["Edit", "Archive", "Delete"]) {
            const button = within(row).getByRole("button", { name });

            expect(isDisabled(button)).toBe(true);
        }

        harness.readFails = false;
        await user.click(screen.getByRole("button", { name: "Try again" }));
        await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

        const edit = within(await rowOf("Procedure b")).getByRole("button", { name: "Edit" });

        expect(isDisabled(edit)).toBe(false);
    });

    it("archives a row, and deletes only after a confirmation", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        renderCard();

        const row = await rowOf("Procedure a");

        await user.click(within(row).getByRole("button", { name: "Archive" }));
        await waitFor(() => expect(harness.calls).toEqual([{ args: { id: "a" }, name: "archive" }]));

        await user.click(within(row).getByRole("button", { name: "Delete" }));

        const confirm = await screen.findByRole("alertdialog");

        expect(harness.calls).toHaveLength(1);

        await user.click(within(confirm).getByRole("button", { name: "Delete" }));
        await waitFor(() => expect(harness.calls[1]).toEqual({ args: { id: "a" }, name: "delete" }));
    });

    it("lets a keyboard scroll the archived list, as it can the active one", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        harness.archived = [procedure("old", { status: "archived" })];
        renderCard();

        await user.click(await screen.findByRole("button", { name: "Archived procedures" }));
        await screen.findByText("Procedure old");

        expect(screen.getByRole("region", { name: "Learned procedures" }).tabIndex).toBe(0);
        expect(screen.getByRole("region", { name: "Archived procedures" }).tabIndex).toBe(0);
    });

    it("lists archived rows once opened and shows the cap message when bringing one back is refused", async () => {
        const user = userEvent.setup();

        harness.archived = [procedure("old", { status: "archived" })];
        harness.failWith = new Error("Too many active procedures here: archive one before you bring this one back");
        renderCard();

        await user.click(await screen.findByRole("button", { name: "Archived procedures" }));
        await user.click(within(await rowOf("Procedure old")).getByRole("button", { name: "Bring back" }));

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Too many active procedures here: archive one before you bring this one back"));
    });

    it("warns that capture stopped only where every procedure is locked and the scope is at its cap", async () => {
        harness.active = [
            ...Array.from({ length: 20 }, (_, index) => procedure(`full-${String(index)}`, { botId: "bot-1" as never, lockedAt: NOW })),
            ...Array.from({ length: 20 }, (_, index) => procedure(`mixed-${String(index)}`, { lockedAt: index === 0 ? undefined : NOW })),
        ];
        renderCard();

        // Waits on plain text first: a role query over forty rows is slow to poll while they render.
        await screen.findByText("Bot · Docs helper");

        const section = screen.getByRole("region", { name: "Bot · Docs helper" });

        expect(within(section).getByText(STOPPED)).toBeTruthy();
        expect(screen.getAllByText(STOPPED)).toHaveLength(1);
    });

    it("warns that capture stopped across the account when every procedure is locked and the account is at its cap, though no scope is", async () => {
        // 200 locked procedures over 20 bots, 10 each: no scope is full, the account is.
        harness.active = Array.from({ length: 200 }, (_, index) =>
            procedure(`p-${String(index)}`, { botId: `bot-${String(index % 20)}` as never, lockedAt: NOW }),
        );
        renderCard();

        await screen.findByText("Procedure p-0");

        expect(screen.getAllByText(ACCOUNT_STOPPED)).toHaveLength(1);
    });

    it("keeps the edit dialog open while a save runs, and keeps the draft when the save is refused", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        harness.failWith = new Error("That procedure changed meanwhile");
        let release: () => void = () => {};

        // The project's TypeScript lib has no `Promise.withResolvers` yet.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        harness.gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        renderCard();

        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Edit" }));

        const dialog = await screen.findByRole("dialog");

        await user.clear(within(dialog).getByLabelText("Title"));
        await user.type(within(dialog).getByLabelText("Title"), "Renamed");
        await user.click(within(dialog).getByRole("button", { name: "Save" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));

        // The draft is fixed while the save runs: text typed now would be lost when a successful save closes the dialog.
        expect((within(dialog).getByLabelText("Title") as HTMLInputElement).disabled).toBe(true);

        act(() => {
            within(dialog).getByLabelText("Title").focus();
        });
        await user.keyboard("{Escape}");
        release();
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That procedure changed meanwhile"));

        expect(screen.getByRole("dialog")).toBe(dialog);
        expect((within(dialog).getByLabelText("Title") as HTMLInputElement).value).toBe("Renamed");

        // Once the save has answered, Escape closes it again.
        act(() => {
            within(dialog).getByLabelText("Title").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("is disabled with memory off and says capture is off while rows stay", async () => {
        harness.settings = { learnedSkillsEnabled: false, memoryEnabled: false };
        harness.active = [procedure("a")];
        renderCard();

        const control = screen.getByRole("switch", { name: "Save learned procedures" });

        expect(control.matches(":disabled, [data-disabled]")).toBe(true);
        expect(await screen.findByText("Capture is off; your saved procedures stay.")).toBeTruthy();
        expect(screen.getByText(NEEDS_MEMORY)).toBeTruthy();
    });

    it("still lets the person turn learning off while the organization's policy is unknown", () => {
        policy.unavailable = true;
        harness.settings = { learnedSkillsEnabled: true, memoryEnabled: true };
        renderCard();

        expect(screen.getByRole("switch", { name: "Save learned procedures" }).matches(":disabled, [data-disabled]")).toBe(false);
    });

    it("offers no enablement while the organization's policy is unknown, since a lock on memory may be in it", () => {
        policy.unavailable = true;
        harness.settings = { learnedSkillsEnabled: false, memoryEnabled: true };
        renderCard();

        expect(screen.getByRole("switch", { name: "Save learned procedures" }).matches(":disabled, [data-disabled]")).toBe(true);
    });

    it("counts memory as on when the organization's policy turns it on for a run, though the person stored off", () => {
        policy.overrides = { memoryEnabled: true };
        harness.settings = { learnedSkillsEnabled: false, memoryEnabled: false };
        renderCard();

        expect(screen.queryByText(NEEDS_MEMORY)).toBeNull();
        expect(screen.getByRole("switch", { name: "Save learned procedures" }).matches(":disabled, [data-disabled]")).toBe(false);
    });

    it("turns capture on with exactly the value the switch shows, and shows the server's message when that is refused", async () => {
        const user = userEvent.setup();

        harness.settings = { learnedSkillsEnabled: false, memoryEnabled: true };
        harness.refuseEnable = new Error("Learned procedures cannot be turned on from an impersonated or grant session");
        renderCard();

        await user.click(screen.getByRole("switch", { name: "Save learned procedures" }));

        await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Learned procedures cannot be turned on from an impersonated or grant session"));
        expect(harness.updates).toEqual([{ learnedSkillsEnabled: true }]);
    });

    it("says an edit does not lock the row while an admin acts as the owner", async () => {
        const user = userEvent.setup();

        harness.active = [procedure("a")];
        harness.impersonation = "impersonating";
        renderCard();

        await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Edit" }));

        const dialog = await screen.findByRole("dialog");

        expect(within(dialog).getByText(NOT_LOCKED)).toBeTruthy();
        expect(within(dialog).queryByText(SAVING_LOCKS)).toBeNull();

        await user.clear(within(dialog).getByLabelText("Title"));
        await user.type(within(dialog).getByLabelText("Title"), "Renamed");
        await user.click(within(dialog).getByRole("button", { name: "Save" }));

        await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Procedure saved"));
    });

    it("cannot edit or delete a procedure its owner edited while an admin acts as the owner, and says why", async () => {
        harness.active = [procedure("a", { lockedAt: NOW }), procedure("b")];
        harness.impersonation = "impersonating";
        renderCard();

        const locked = within(await rowOf("Procedure a"));
        const note = locked.getByText(OWNER_EDITED);

        for (const name of ["Edit", "Delete"]) {
            const button = locked.getByRole("button", { name }) as HTMLButtonElement;

            expect(button.disabled || button.getAttribute("aria-disabled") === "true").toBe(true);
            expect(button.getAttribute("aria-describedby")).toContain(note.id);
        }

        expect((locked.getByRole("button", { name: "Archive" }) as HTMLButtonElement).disabled).toBe(false);

        const open = within(await rowOf("Procedure b"));

        expect(open.queryByText(OWNER_EDITED)).toBeNull();
        expect((open.getByRole("button", { name: "Edit" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("marks a procedure an admin changed, apart from one the owner locked", async () => {
        harness.active = [procedure("a", { editedByImpersonator: true }), procedure("b", { lockedAt: NOW })];
        renderCard();

        expect(within(await rowOf("Procedure a")).getByText("Changed by an admin")).toBeTruthy();
        expect(within(await rowOf("Procedure b")).queryByText("Changed by an admin")).toBeNull();
    });

    describe("focus after a row leaves its list", () => {
        const archiveButton = (row: HTMLElement) => within(row).getByRole("button", { name: "Archive" });

        beforeEach(() => {
            harness.removesRows = true;
        });

        it("moves to the Archive button of the next row, else the previous one, else the list's heading", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b"), procedure("c")];
            renderCard();

            await user.click(archiveButton(await rowOf("Procedure b")));
            await waitFor(() => expect(screen.queryByText("Procedure b")).toBeNull());

            expect(document.activeElement).toBe(archiveButton(await rowOf("Procedure c")));

            await user.click(archiveButton(await rowOf("Procedure c")));
            await waitFor(() => expect(screen.queryByText("Procedure c")).toBeNull());

            expect(document.activeElement).toBe(archiveButton(await rowOf("Procedure a")));

            await user.click(archiveButton(await rowOf("Procedure a")));
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Saved procedures" }));
        });

        it("moves on to the first row of the next group when the last row of a group leaves", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("own"), procedure("helper", { botId: "bot-1" as never })];
            renderCard();

            await user.click(archiveButton(await rowOf("Procedure own")));
            await waitFor(() => expect(screen.queryByText("Procedure own")).toBeNull());

            expect(document.activeElement).toBe(archiveButton(await rowOf("Procedure helper")));
        });

        it("keeps the rows busy until the list is read again after a change, so a second one cannot start before the first row leaves", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b"), procedure("c")];
            renderCard();

            const nextArchive = archiveButton(await rowOf("Procedure b"));
            let release: () => void = () => {};

            // The project's TypeScript lib has no `Promise.withResolvers` yet.
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
            harness.readGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            await user.click(archiveButton(await rowOf("Procedure a")));
            await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Procedure archived"));

            // Archived, but the list has not been read again: row a is still shown, and nothing else can be archived yet.
            expect(screen.getByText("Procedure a")).toBeTruthy();
            expect((nextArchive as HTMLButtonElement).disabled || nextArchive.getAttribute("aria-disabled") === "true").toBe(true);

            release();
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(nextArchive);
            await waitFor(() => expect(nextArchive.getAttribute("aria-disabled") === "true" || (nextArchive as HTMLButtonElement).disabled).toBe(false));
        });

        it("drops the focus move when the read after the change fails, so a later read that removes the row does not pull focus", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b")];
            renderCard();

            await screen.findByText("Procedure a");
            harness.readFails = true;
            await user.click(archiveButton(await rowOf("Procedure a")));
            await screen.findByText("Learned procedures could not be loaded.");

            harness.readFails = false;
            await user.click(screen.getByRole("button", { name: "Try again" }));
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(document.body);
        });

        it("moves to the next row's Delete button after a confirmed delete", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b")];
            renderCard();

            await user.click(within(await rowOf("Procedure a")).getByRole("button", { name: "Delete" }));
            await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(within(await rowOf("Procedure b")).getByRole("button", { name: "Delete" }));
        });

        it("moves to the next archived row's Bring back button, then to the Archived toggle", async () => {
            const user = userEvent.setup();

            harness.archived = [procedure("x", { status: "archived" }), procedure("y", { status: "archived" })];
            renderCard();

            const toggle = await screen.findByRole("button", { name: "Archived procedures" });

            await user.click(toggle);
            await user.click(within(await rowOf("Procedure x")).getByRole("button", { name: "Bring back" }));
            await waitFor(() => expect(screen.queryByText("Procedure x")).toBeNull());

            expect(document.activeElement).toBe(within(await rowOf("Procedure y")).getByRole("button", { name: "Bring back" }));

            await user.click(within(await rowOf("Procedure y")).getByRole("button", { name: "Bring back" }));
            await waitFor(() => expect(screen.queryByText("Procedure y")).toBeNull());

            expect(document.activeElement).toBe(toggle);
        });

        it("leaves focus where the person moved it while the change was still running", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b")];
            let release: () => void = () => {};

            // The project's TypeScript lib has no `Promise.withResolvers` yet.
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
            harness.gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            renderCard();

            await user.click(archiveButton(await rowOf("Procedure a")));

            const elsewhere = screen.getByRole("switch", { name: "Save learned procedures" });

            elsewhere.focus();
            release();
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(elsewhere);
        });

        it("does not move focus later for a row whose change was refused, when something else removes that row", async () => {
            const user = userEvent.setup();

            harness.active = [procedure("a"), procedure("b")];
            harness.failWith = new Error("The archive is full of procedures you edited: delete one before you archive another");
            const { client } = renderCard();

            const button = archiveButton(await rowOf("Procedure a"));

            button.focus();
            await user.click(button);
            await waitFor(() => expect(toast.error).toHaveBeenCalled());

            expect(document.activeElement).toBe(button);

            // Another tab archives it: the next read no longer has the row, and the focus it held falls to the page body.
            harness.active = [procedure("b")];
            await act(async () => {
                await client.invalidateQueries();
            });
            await waitFor(() => expect(screen.queryByText("Procedure a")).toBeNull());

            expect(document.activeElement).toBe(document.body);
        });
    });
});
