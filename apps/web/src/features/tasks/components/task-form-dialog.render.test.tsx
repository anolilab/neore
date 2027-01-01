/**
 * The task form opened from a chat draft: an over-limit draft is described to a screen reader through the field, and the reason the
 * prefill left the project out shows beside the project field while that prefill is in use.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { INSTRUCTIONS_MAX } from "../lib/task-board";
import TaskFormDialog from "./task-form-dialog";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (message: { id: string }) => message.id, locale: "en-US" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQuery: () => {
            return { data: undefined };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                tasks: {
                    functions: {
                        listTaskSkillOptions: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/devices/hooks/use-computer-places", () => {
    return {
        useComputerPlaces: () => {
            return { hasFailed: false, isLoading: true, obstacle: undefined, places: [] };
        },
    };
});
vi.mock("../hooks/use-task-projects", () => {
    return {
        default: () => {
            return {
                failed: false,
                hasMore: false,
                isLoadingMore: false,
                loadMore: () => {},
                projects: [],
                readableProjects: [],
                retry: () => {},
            };
        },
    };
});
const person = vi.hoisted(() => {
    return { ensureSaved: vi.fn(async () => {}), zone: "Europe/Berlin" };
});

vi.mock("@/features/time-zone/hooks/use-person-zone", () => {
    return { usePersonZone: () => person };
});
const catalog = vi.hoisted(() => {
    return { models: [] as { filterCapabilities?: string[]; id: string; name: string }[] };
});

vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => catalog.models };
});
vi.mock("@neore/ui/components/responsive-dialog", () => {
    const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;

    return {
        Dialog: Box,
        DialogContent: Box,
        DialogDescription: Box,
        DialogFooter: Box,
        DialogHeader: Box,
        DialogPanel: Box,
        DialogTitle: Box,
    };
});
vi.mock("@/features/projects/components/project-repo-picker", () => {
    return { default: () => null };
});
vi.mock("@/features/prompts/components/prompt-model-selector", () => {
    return { default: () => null };
});
vi.mock("@/features/settings/components/chat/deliver-to-select", () => {
    return {
        default: ({ onSaved, value }: { onSaved: (connectionId: null | string) => void; value: null | string }) => (
            <div data-testid="deliver-to" data-value={String(value)}>
                <button onClick={() => onSaved(null)} type="button">
                    switch off
                </button>
            </div>
        ),
    };
});

const FOLLOW_ZONE = /My time zone, wherever I am/u;
const NEXT_RUN = /Next run/u;
const LIMIT_NOTE = /These instructions are/u;
const NOTICE = "That project could not be read, so the task opens without it.";

const mount = (prefill: Record<string, unknown>, notice?: string) =>
    render(<TaskFormDialog goals={[]} notice={notice} onClose={() => {}} onSubmit={async () => {}} open prefill={prefill} tasks={[]} />);

// The selects' positioning needs a constructible observer; the setup's mock is an arrow function.
beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("task form from a draft", () => {
    it("points the instructions field at the limit note for an over-limit draft", async () => {
        mount({ instructions: "a".repeat(INSTRUCTIONS_MAX + 10), title: "t" });

        const field = await screen.findByLabelText("Instructions");
        const described = (field.getAttribute("aria-describedby") ?? "").split(" ");
        const note = screen.getByText(LIMIT_NOTE);

        expect(described).toContain(note.id);
        expect(note.id).not.toBe("");
    });

    it("describes the field by nothing it does not show for a draft that fits", async () => {
        mount({ instructions: "fits", title: "t" });

        const field = await screen.findByLabelText("Instructions");

        expect(field.getAttribute("aria-describedby")).toBeNull();
    });

    it("shows why the project was left out beside the project field", async () => {
        mount({ instructions: "fits", title: "t" }, NOTICE);

        const note = await screen.findByText(NOTICE);

        expect(note.getAttribute("role")).toBe("status");
    });

    it("shows no note when nothing was left out", async () => {
        mount({ instructions: "fits", title: "t" });

        await screen.findByLabelText("Instructions");

        expect(screen.queryByText(NOTICE)).toBeNull();
    });

    it("shows the note, and points the repository field at it, once a coding agent is the assignee", async () => {
        mount({ assignee: "codex", instructions: "fits", title: "t" }, NOTICE);

        const note = await screen.findByText(NOTICE);
        const repo = await screen.findByLabelText("Repository");

        expect(note.getAttribute("role")).toBe("status");
        expect((repo.getAttribute("aria-describedby") ?? "").split(" ")).toContain(note.id);
    });

    it("marks the instructions invalid as soon as text over the limit is entered, before any submit", async () => {
        mount({ instructions: "fits", title: "t" });

        const field = await screen.findByLabelText("Instructions");

        expect(field.getAttribute("aria-invalid")).toBe("false");
        fireEvent.change(field, { target: { value: "a".repeat(INSTRUCTIONS_MAX + 1) } });
        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(screen.getByText(LIMIT_NOTE)).toBeTruthy();
    });
});

describe("the time zone of a repeating task", () => {
    beforeEach(() => {
        // A Wednesday, 13:00 in Berlin.
        vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12, 0), toFake: ["Date"] });
        person.ensureSaved.mockClear();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const mountRepeating = (onSubmit: (payload: Record<string, unknown>) => Promise<void> = async () => {}) =>
        render(
            <TaskFormDialog
                goals={[]}
                onClose={() => {}}
                onSubmit={onSubmit}
                open
                prefill={{ cronExpression: "0 9 * * 1-5", instructions: "Read the news", title: "News" }}
                tasks={[]}
            />,
        );

    it("shows the next run in the zone the schedule is read in, and in another one once it is typed", async () => {
        mountRepeating();

        expect(await screen.findByText("Next run: Thursday, December 3, 2026 at 9:00 AM GMT+1")).toBeTruthy();

        fireEvent.change(screen.getByLabelText("Name of the time zone"), { target: { value: "America/New_York" } });
        expect(screen.getByText("Next run: Wednesday, December 2, 2026 at 9:00 AM EST")).toBeTruthy();

        const zone = screen.getByLabelText("Name of the time zone");

        fireEvent.change(zone, { target: { value: "Mars/Base" } });
        expect(zone.getAttribute("aria-invalid")).toBe("true");
        expect(screen.queryByText(NEXT_RUN)).toBeNull();
    });

    it("saves a schedule that follows the person's zone, once that zone is saved", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => {
            expect(person.ensureSaved).toHaveBeenCalledOnce();
        });

        mountRepeating(onSubmit);

        await user.click(await screen.findByRole("combobox", { name: "Time zone" }));
        await user.click(await screen.findByRole("option", { name: FOLLOW_ZONE }));

        expect(screen.queryByLabelText("Name of the time zone")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Create task" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());

        expect(onSubmit.mock.lastCall?.[0]).toMatchObject({ cronExpression: "0 9 * * 1-5", timezoneMode: "follow" });
        expect(onSubmit.mock.lastCall?.[0]).not.toHaveProperty("timezone");
    });

    it("checks a page first, and is not saved while the page has no address", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => {});

        mountRepeating(onSubmit);

        await user.click(await screen.findByRole("switch", { name: "Check first, run only for what changed" }));
        await user.click(screen.getByRole("button", { name: "Create task" }));

        expect(screen.getByRole("alert").textContent).toBe("Fill in every source to check first, or turn the check off");
        expect(onSubmit).not.toHaveBeenCalled();

        await user.type(screen.getByLabelText("Page address"), "https://example.com/prices");
        await user.click(screen.getByRole("button", { name: "Create task" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());

        expect(onSubmit.mock.lastCall?.[0]).toMatchObject({ precheck: { sources: [{ kind: "page", url: "https://example.com/prices" }] } });
    });
});

describe("a task that waits after each run", () => {
    it("takes an amount and a unit in place of a clock schedule, and is not saved with none", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async (_payload: Record<string, unknown>) => {});

        render(
            <TaskFormDialog
                goals={[]}
                onClose={() => {}}
                onSubmit={onSubmit}
                open
                prefill={{ cronExpression: "0 9 * * 1-5", instructions: "Read the news", title: "News" }}
                tasks={[]}
            />,
        );

        await user.click(await screen.findByRole("combobox", { name: "Repeat" }));
        await user.click(await screen.findByRole("option", { name: "A set time after the last run ends" }));

        // No clock, so no zone.
        expect(screen.queryByRole("combobox", { name: "Time zone" })).toBeNull();

        const amount = screen.getByRole("spinbutton", { name: "Wait after each run" });

        await user.clear(amount);
        await user.click(screen.getByRole("button", { name: "Create task" }));
        expect(amount.getAttribute("aria-invalid")).toBe("true");
        expect(onSubmit).not.toHaveBeenCalled();

        await user.type(amount, "90");
        await user.click(screen.getByRole("combobox", { name: "Unit of the wait" }));
        await user.click(await screen.findByRole("option", { name: "minutes" }));
        await user.click(screen.getByRole("button", { name: "Create task" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());

        expect(onSubmit.mock.lastCall?.[0]).toMatchObject({ cronExpression: undefined, waitAfterRunMinutes: 90 });
        expect(onSubmit.mock.lastCall?.[0]).not.toHaveProperty("timezone");
    });
});

describe("the messenger destination of a task", () => {
    const editing = (overrides: Record<string, unknown>) => {
        return {
            _id: "task-1",
            attemptCount: 0,
            codingAgent: null,
            computerAgent: null,
            computerRun: null,
            lastEnd: null,
            createdAt: 1,
            cronExpression: null,
            deliverTo: null,
            dependsOn: [],
            goalId: null,
            instructions: "Do it",
            lastError: null,
            lastRunNotice: null,
            lastRunThreadId: null,
            lastSkippedAt: null,
            lastSkipNote: null,
            lastSkipReason: null,
            maxRepairRounds: 2,
            model: null,
            nextRunAt: null,
            parentTaskId: null,
            precheck: null,
            precheckLookedAt: null,
            precheckUnreadable: false,
            projectId: null,
            reasoningEffort: null,
            resultSummary: null,
            reviewNote: null,
            runDestination: null,
            schedulePausedReason: null,
            skillId: null,
            status: "todo",
            successCriteria: null,
            timezone: null,
            timezoneMode: null,
            title: "Weekly report",
            updatedAt: 1,
            ...overrides,
        };
    };

    const open = (task: Record<string, unknown>) =>
        render(<TaskFormDialog editingTask={task as never} goals={[]} onClose={() => {}} onSubmit={async () => {}} open tasks={[]} />);

    it("is offered for a recurring task", async () => {
        open(editing({ cronExpression: "0 9 * * 1" }));

        expect(await screen.findByTestId("deliver-to")).toBeTruthy();
    });

    it("is offered from the saved task, not the draft: not for a saved one-off or coding-agent task with no destination", async () => {
        open(editing({ codingAgent: { agent: "codex", repoUrl: "anolilab/neore" }, cronExpression: "0 9 * * 1" }));

        await screen.findByLabelText("Instructions");

        expect(screen.queryByTestId("deliver-to")).toBeNull();
    });

    it("follows what the control saved: a one-off task whose destination is switched off no longer shows it", async () => {
        open(editing({ deliverTo: "conn-1" }));

        const control = await screen.findByTestId("deliver-to");

        expect(control.dataset.value).toBe("conn-1");

        fireEvent.click(screen.getByRole("button", { name: "switch off" }));

        expect(screen.queryByTestId("deliver-to")).toBeNull();
    });

    it("is not offered for a one-off task with no destination", async () => {
        open(editing({}));

        await screen.findByLabelText("Instructions");

        expect(screen.queryByTestId("deliver-to")).toBeNull();
    });

    it("stays visible on a one-off task that still has a destination, so it can be cleared", async () => {
        open(editing({ deliverTo: "conn-1" }));

        expect(await screen.findByTestId("deliver-to")).toBeTruthy();
    });

    it("stays visible on a coding-agent task that still has a destination", async () => {
        open(editing({ codingAgent: { agent: "codex", repoUrl: "anolilab/neore" }, cronExpression: "0 9 * * 1", deliverTo: "conn-1" }));

        expect(await screen.findByTestId("deliver-to")).toBeTruthy();
    });
});

describe("saving a task whose model was retired", () => {
    const saved = {
        _id: "task-1",
        assignee: "chat",
        instructions: "Do it",
        maxRepairRounds: 2,
        model: "cf-kimi-k2.5",
        reasoningEffort: 75,
        status: "todo",
        title: "Weekly report",
        updatedAt: 1,
    };

    const save = async (models: typeof catalog.models) => {
        catalog.models = models;

        const onSubmit = vi.fn(async () => {});

        const user = userEvent.setup();

        render(<TaskFormDialog editingTask={saved as never} goals={[]} onClose={() => {}} onSubmit={onSubmit} open tasks={[]} />);
        // An unrelated edit: the title.
        await user.type(screen.getByLabelText("Title"), " (draft)");
        await user.click(screen.getByRole("button", { name: "Save changes" }));
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));

        return (onSubmit.mock.calls[0] as unknown as [{ model?: string; reasoningEffort?: number; title?: string }])[0];
    };

    // The effort is decided by the entry under the exact saved id: reading it from the replacement, which advertises no reasoning here,
    // would erase the saved effort. The form shows no effort control then, as the replacement offers none.
    it("keeps its saved effort and model on an unrelated edit, and shows no effort control when the replacement does not reason", async () => {
        const payload = await save([{ filterCapabilities: ["vision"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" }]);

        expect(screen.queryByText("Reasoning effort")).toBeNull();
        expect(payload.title).toBe("Weekly report (draft)");
        expect(payload.model).toBe("cf-kimi-k2.5");
        expect(payload.reasoningEffort).toBe(75);
    });

    // The exact-id lookup finds nothing for the retired id, so only the alias-aware one can show the replacement's slider, at the saved effort
    // (75, "Medium-high", not the slider's default of 50).
    it("shows the replacement's effort control at the saved effort when the replacement reasons", () => {
        catalog.models = [{ filterCapabilities: ["reasoning"], id: "cf-qwen3.8-27b", name: "Qwen3.8 27B" }];

        render(<TaskFormDialog editingTask={saved as never} goals={[]} onClose={() => {}} onSubmit={async () => {}} open tasks={[]} />);

        expect(screen.getAllByText("Reasoning effort").length).toBeGreaterThan(0);
        expect(screen.getByText("Medium-high")).toBeTruthy();
    });
});

describe("a task changed elsewhere while its form is open", () => {
    const opened = {
        _id: "task-1",
        cronExpression: "0 9 * * *",
        dependsOn: [],
        instructions: "Do it",
        maxRepairRounds: 2,
        revision: "r1",
        schedulePausedReason: null,
        status: "todo",
        title: "Weekly report",
        updatedAt: 1,
    };
    const newer = { ...opened, instructions: "Do it well", revision: "r2", schedulePausedReason: "The model is gone.", title: "Their title" };

    const openWith = (tasks: unknown[], onSubmit: (payload: unknown) => Promise<void> = async () => {}) => {
        const form = (board: unknown[]) => (
            <TaskFormDialog editingTask={opened as never} goals={[]} onClose={() => {}} onSubmit={onSubmit} open tasks={board as never} />
        );
        const { rerender } = render(form(tasks));

        return { change: (board: unknown[]) => rerender(form(board)) };
    };
    const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;

    it("saves with the version it was opened on, and keeps what was typed when that is refused", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async () => {
            throw Object.assign(new Error("English words"), { data: { code: "TASK_CHANGED" } });
        });

        openWith([opened], onSubmit);
        await user.type(screen.getByLabelText("Title"), " (mine)");
        await user.click(screen.getByRole("button", { name: "Save changes" }));

        expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ revision: "r1", title: "Weekly report (mine)" }));
        expect(field("Title")).toBe("Weekly report (mine)");
    });

    it("shows the newer version and puts the person's changes back on top of it", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async () => {});
        const { change } = openWith([opened], onSubmit);

        await user.type(screen.getByLabelText("Title"), " (mine)");
        change([newer]);

        expect(screen.getByText("Changed: Instructions and Title. Look at the newer version before you save. What you typed is kept.")).toBeTruthy();
        // Nothing moves under the person's hands.
        expect(field("Title")).toBe("Weekly report (mine)");

        await user.click(screen.getByRole("button", { name: "Show the newer version" }));

        expect([field("Title"), field("Instructions")]).toStrictEqual(["Their title", "Do it well"]);
        expect(screen.getByText("The schedule is paused: The model is gone. Saving turns it back on.")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Put my changes back" }));

        expect([field("Title"), field("Instructions")]).toStrictEqual(["Weekly report (mine)", "Do it well"]);

        await user.click(screen.getByRole("button", { name: "Save changes" }));

        expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ instructions: "Do it well", revision: "r2", title: "Weekly report (mine)" }));
    });

    it("keeps what was typed through a second change, also one that came while the newer version was shown", async () => {
        const user = userEvent.setup();
        const { change } = openWith([newer]);

        await user.type(screen.getByLabelText("Title"), " (mine)");
        await user.click(screen.getByRole("button", { name: "Show the newer version" }));
        change([{ ...newer, instructions: "Do it best", revision: "r3" }]);
        await user.click(screen.getByRole("button", { name: "Show the newer version" }));
        await user.click(screen.getByRole("button", { name: "Put my changes back" }));

        expect([field("Title"), field("Instructions")]).toStrictEqual(["Weekly report (mine)", "Do it best"]);
    });

    it("says nothing when only a run moved the task on", () => {
        openWith([{ ...opened, status: "failed", updatedAt: 2 }]);

        expect(screen.queryByRole("button", { name: "Show the newer version" })).toBeNull();
    });
});
