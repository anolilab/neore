// @vitest-environment jsdom

/**
 * The restore dialog against a fake backend that behaves like the real one: the dry run's list is read by a query and
 * cleared by the acknowledgement, the choice goes back as row indexes, and every result is one of the backend's fixed phrases.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { EndPhrase, PlanRow } from "./restore-plan";

const TOKEN = "b".repeat(64);

const harness = vi.hoisted(() => {
    return {
        applyHold: undefined as Promise<void> | undefined,
        applyResult: { callId: "apply-1", sent: true } as { callId?: string; reason?: string; sent: boolean },
        calls: [] as { args: Record<string, unknown>; name: string }[],
        planResult: { callId: "plan-1", sent: true } as { callId?: string; reason?: string; sent: boolean },
        reads: {} as Record<string, unknown>,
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
vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: ({ error }: { error: Error }) => error.message };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");
    const record = (name: string, args: Record<string, unknown>) => {
        harness.calls.push({ args, name });
    };

    const crpc = {
        acp: {
            checkpoints: {
                acknowledgeRestorePlan: {
                    mutationOptions: () => {
                        return {
                            mutationFn: async (args: Record<string, unknown>) => {
                                record("acknowledgeRestorePlan", args);
                                // The backend blanks the list: any later read of the call answers `cleared`.
                                harness.reads[args.callId as string] = { state: "cleared" };

                                return null;
                            },
                        };
                    },
                },
                applyHostRestore: {
                    mutationOptions: () => {
                        return {
                            mutationFn: async (args: Record<string, unknown>) => {
                                record("applyHostRestore", args);

                                if (harness.applyHold !== undefined) {
                                    await harness.applyHold;
                                }

                                return harness.applyResult;
                            },
                        };
                    },
                },
                getRestorePlan: {
                    queryKey: (args: unknown) => ["getRestorePlan", args],
                    queryOptions: (args: unknown) => {
                        if (args === skipToken) {
                            return { queryFn: skipToken, queryKey: ["getRestorePlan", "skip"] };
                        }

                        const { callId } = args as { callId: string };

                        return {
                            queryFn: async () => {
                                const read = harness.reads[callId] ?? { state: "running" };

                                if (read === "fails") {
                                    throw new Error("the read failed");
                                }

                                return read;
                            },
                            queryKey: ["getRestorePlan", args],
                        };
                    },
                },
                planHostRestore: {
                    mutationOptions: () => {
                        return {
                            mutationFn: async (args: Record<string, unknown>) => {
                                record("planHostRestore", args);

                                return harness.planResult;
                            },
                        };
                    },
                },
            },
        },
    };

    return { useCRPC: () => crpc };
});

const { default: RestoreFilesDialog } = await import("./restore-files-dialog");

const row = (path: string, flags: Partial<PlanRow> = {}): PlanRow => {
    return { conflict: false, edited: false, op: "restore", path, ...flags };
};

const ROWS = [row("src/a.ts"), row("src/b.ts", { edited: true }), row("src/c.ts", { conflict: true }), row("src/d.ts", { op: "delete" })];

const planned = (rows: PlanRow[] = ROWS) => {
    return { paths: rows, state: "planned", token: TOKEN };
};

const callsOf = (name: string) => harness.calls.filter((call) => call.name === name);

const client = { current: new QueryClient() };

const open = (props: { onOpenChange?: (open: boolean) => void } = {}) =>
    render(
        <QueryClientProvider client={client.current}>
            <RestoreFilesDialog messageId="m1" onOpenChange={props.onOpenChange ?? vi.fn()} open threadId="th1" />
        </QueryClientProvider>,
    );

const STILL_REMEMBERS = /still remembers/u;
const MEMORY_NOTICE = /The agent still remembers the whole conversation/u;
const FORGOT = /forg(?:ot|et)/iu;

const listIsShown = async () => await screen.findByRole("list", { name: "Files that would change" });

beforeEach(() => {
    harness.calls = [];
    harness.reads = {};
    harness.planResult = { callId: "plan-1", sent: true };
    harness.applyResult = { callId: "apply-1", sent: true };
    harness.applyHold = undefined;
    client.current = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The dialog is a bottom sheet below the mobile breakpoint; these tests use the desktop one.
    vi.stubGlobal("matchMedia", (query: string) => {
        return { addEventListener: vi.fn(), addListener: vi.fn(), matches: false, media: query, removeEventListener: vi.fn(), removeListener: vi.fn() };
    });
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("the list", () => {
    it("asks for the dry run once, then shows what would change", async () => {
        harness.reads["plan-1"] = planned();
        open();

        await listIsShown();

        expect(callsOf("planHostRestore")).toEqual([{ args: { messageId: "m1", threadId: "th1" }, name: "planHostRestore" }]);
        expect(screen.getAllByRole("checkbox")).toHaveLength(4);
    });

    it("keeps the paths out of analytics capture", async () => {
        harness.reads["plan-1"] = planned();
        open();
        await listIsShown();

        // eslint-disable-next-line testing-library/no-node-access -- the capture class sits on an ancestor of the list: that is what is under test
        expect(screen.getByRole("list", { name: "Files that would change" }).closest(".ph-no-capture")).not.toBeNull();
    });

    it("starts with edited and conflicting rows unticked and the others ticked", async () => {
        harness.reads["plan-1"] = planned();
        open();
        await listIsShown();

        expect(screen.getByRole("checkbox", { name: "src/a.ts" }).getAttribute("aria-checked")).toBe("true");
        expect(screen.getByRole("checkbox", { name: "src/b.ts" }).getAttribute("aria-checked")).toBe("false");
        expect(screen.getByRole("checkbox", { name: "src/c.ts" }).getAttribute("aria-checked")).toBe("false");
        expect(screen.getByRole("checkbox", { name: "src/d.ts" }).getAttribute("aria-checked")).toBe("true");
        expect(screen.getByText("2 of 4 selected")).toBeTruthy();
    });

    it("says why a row needs a second look, and what it does to its file", async () => {
        harness.reads["plan-1"] = planned();
        open();
        await listIsShown();

        expect(screen.getByRole("checkbox", { name: "src/b.ts" }).getAttribute("aria-describedby")).toBeTruthy();
        expect(screen.getByText("Overwrite · Changed since this turn")).toBeTruthy();
        expect(screen.getByText("Overwrite · On disk, but in no saved state")).toBeTruthy();
        expect(screen.getByText("Delete")).toBeTruthy();
    });

    it("clears the list on the backend once shown, and keeps no path in the query cache", async () => {
        harness.reads["plan-1"] = planned();
        open();
        await listIsShown();

        await waitFor(() =>
            expect(callsOf("acknowledgeRestorePlan")).toEqual([{ args: { callId: "plan-1", threadId: "th1" }, name: "acknowledgeRestorePlan" }]),
        );
        // The live read now answers `cleared`; the list stays on screen from state, and nothing in the cache holds a path.
        await waitFor(() =>
            expect(
                JSON.stringify(
                    client.current
                        .getQueryCache()
                        .getAll()
                        .map((query) => query.state.data),
                ),
            ).not.toContain("src/"),
        );
        expect(screen.getAllByRole("checkbox")).toHaveLength(4);
    });

    it("says before the buttons that a restore is files only, and says once that the agent keeps its memory", async () => {
        harness.reads["plan-1"] = planned();
        open();
        await listIsShown();

        const filesOnly = screen.getByText("Restoring puts files back. Commands the agent ran are not undone, and a commit the agent made stays.");
        const memory = screen.getByText(MEMORY_NOTICE);
        const restore = screen.getByRole("button", { name: "Restore files" });

        expect(screen.getAllByText(STILL_REMEMBERS)).toHaveLength(1);
        expect(filesOnly.compareDocumentPosition(restore)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(memory.compareDocumentPosition(restore)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        expect(document.body.textContent).not.toMatch(FORGOT);
    });

    const many = (count: number) => Array.from({ length: count }, (_, index) => row(`f${String(index)}.ts`));

    it("shows a list of exactly 200 rows", async () => {
        harness.reads["plan-1"] = planned(many(200));
        open();

        await listIsShown();
        expect(screen.getAllByRole("checkbox")).toHaveLength(200);
    });

    // A test of its own: in one with the list of 200, that list came back from the query cache first, and drawing it again took
    // longer than `findBy*` waits on a busy machine.
    it("shows the too-many state past 200 rows", async () => {
        harness.reads["plan-1"] = planned(many(201));
        open();

        expect(await screen.findByText("Too many files changed to list here (more than 200).")).toBeTruthy();
        expect(screen.queryByRole("checkbox")).toBeNull();
    });
});

describe("selecting and restoring", () => {
    it("sends the ticked rows as indexes, never as paths", async () => {
        harness.reads["plan-1"] = planned();

        const user = userEvent.setup();

        open();
        await listIsShown();
        // Tick the edited row (1), untick the first (0): the delete row (3) stays ticked.
        await user.click(screen.getByRole("checkbox", { name: "src/b.ts" }));
        await user.click(screen.getByRole("checkbox", { name: "src/a.ts" }));
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        await waitFor(() => expect(callsOf("applyHostRestore")).toHaveLength(1));

        const args = callsOf("applyHostRestore")[0]?.args;

        expect(args).toEqual({ messageId: "m1", planToken: TOKEN, selected: [1, 3], threadId: "th1" });
        expect(JSON.stringify(args)).not.toContain("src/");
    });

    it("cannot restore with nothing ticked", async () => {
        harness.reads["plan-1"] = planned([row("src/a.ts", { edited: true })]);
        open();
        await listIsShown();

        expect((screen.getByRole("button", { name: "Restore files" }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText("0 of 1 selected")).toBeTruthy();
    });

    it("toggles a row from the keyboard", async () => {
        harness.reads["plan-1"] = planned();

        const user = userEvent.setup();

        open();
        await listIsShown();

        const box = screen.getByRole("checkbox", { name: "src/b.ts" });

        box.focus();
        await user.keyboard(" ");

        expect(box.getAttribute("aria-checked")).toBe("true");
    });

    it("reads the apply by its own call and shows the restored files with their counts", async () => {
        harness.reads["plan-1"] = planned();
        harness.reads["apply-1"] = { counts: { restored: 2, skipped: 0 }, phrase: "restored", state: "done" };

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        expect(await screen.findByText("Files restored to before this message")).toBeTruthy();
        expect(screen.getByText("2 files restored")).toBeTruthy();
        // The paths are gone once the result is shown.
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("shows a partial restore with how many were skipped", async () => {
        harness.reads["plan-1"] = planned();
        harness.reads["apply-1"] = { counts: { restored: 3, skipped: 1 }, phrase: "partly_restored", state: "done" };

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        expect(await screen.findByText("Files partly restored to before this message")).toBeTruthy();
        expect(screen.getByText("3 files restored, 1 file skipped")).toBeTruthy();
    });

    it("says it is restoring, never that it is looking things up, while the apply is being queued", async () => {
        harness.reads["plan-1"] = planned();

        // The backend takes a moment to queue the apply: the dialog says it is restoring meanwhile.
        let queued!: () => void;

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        harness.applyHold = new Promise<void>((resolve) => {
            queued = resolve;
        });

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        const status = await screen.findByRole("status");

        expect(status.textContent).toBe("Restoring files…");
        expect(screen.queryByText("Looking up what would change…")).toBeNull();
        queued();
    });

    it("waits while the restore runs", async () => {
        harness.reads["plan-1"] = planned();

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        expect(await screen.findByRole("status")).toHaveProperty("textContent", "Restoring files…");
    });
});

describe("results", () => {
    const REFUSED: [EndPhrase, string][] = [
        ["folder_changed", "The folder changed since the list was made. Check again."],
        ["session_running", "Another session of this folder is running. Stop it, then try again."],
        ["checkpoint_gone", "The saved state for this turn is gone."],
        ["not_enabled", "File checkpoints are not turned on for this folder."],
        ["too_many", "Too many files changed to list here (more than 200)."],
        ["git_missing", "Git was not found on your computer, so files cannot be restored."],
        ["outside_folder", "A path lies outside the shared folder, so the restore was refused."],
    ];

    it.each(REFUSED)("tells an apply that ended %s in its fixed phrase", async (phrase, text) => {
        harness.reads["plan-1"] = planned();
        harness.reads["apply-1"] = { phrase, state: "refused" };

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe(text);
    });

    it.each(REFUSED)("tells a dry run that ended %s in its fixed phrase", async (phrase, text) => {
        harness.reads["plan-1"] = { phrase, state: "refused" };
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe(text);
        expect(screen.queryByRole("checkbox")).toBeNull();
    });

    it("warns that another session of the folder is running", async () => {
        harness.reads["plan-1"] = { phrase: "session_running", state: "failed" };
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Another session of this folder is running");
    });

    it("tells a restore that could not start why, from the backend's reason", async () => {
        harness.planResult = { reason: "busy", sent: false };
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("A turn, a commit or another restore is running on this chat. Try again when it ends.");
        expect(callsOf("planHostRestore")).toHaveLength(1);
    });

    it("tells a read that is no longer available, never git's text", async () => {
        harness.reads["plan-1"] = { state: "cleared" };
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("The list is not available any more. Try again.");
    });

    it("sends an interrupted restore to the computer, with no way to retry it here", async () => {
        harness.reads["plan-1"] = { phrase: "interrupted", state: "refused" };
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("Finish this on your computer");
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(callsOf("planHostRestore")).toHaveLength(1);
    });

    it("says the list is not available when reading the dry run fails, rather than waiting for ever", async () => {
        harness.reads["plan-1"] = "fails";
        open();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("The list is not available any more. Try again.");
    });

    it("says the result is not available when reading the apply fails", async () => {
        harness.reads["plan-1"] = planned();
        harness.reads["apply-1"] = "fails";

        const user = userEvent.setup();

        open();
        await listIsShown();
        await user.click(screen.getByRole("button", { name: "Restore files" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("The result is not available. Check your files before trying again.");
    });

    it("asks again from the start when the person tries again", async () => {
        harness.planResult = { reason: "offline", sent: false };

        const user = userEvent.setup();

        open();
        await screen.findByRole("alert");

        harness.planResult = { callId: "plan-1", sent: true };
        harness.reads["plan-1"] = planned();
        await user.click(screen.getByRole("button", { name: "Try again" }));

        await listIsShown();
        expect(callsOf("planHostRestore")).toHaveLength(2);
    });
});

describe("the dialog", () => {
    it("is a dialog with a title, and closes with Escape", async () => {
        const onOpenChange = vi.fn();
        const user = userEvent.setup();

        harness.reads["plan-1"] = planned();
        open({ onOpenChange });
        await listIsShown();

        const dialog = screen.getByRole("dialog");

        expect(within(dialog).getByText("Restore files to before this turn")).toBeTruthy();

        await user.keyboard("{Escape}");

        expect(onOpenChange).toHaveBeenCalledWith(false);
    });
});
