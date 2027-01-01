import type { Id } from "@neore/backend/dataModel";
import { describe, expect, it } from "vitest";

import type { BoardTask, TaskStatus } from "./task-board";
import {
    effortAppliesTo,
    findAnnounceableTransitions,
    getTaskFormDefaults,
    groupByStatus,
    looksLikeCron,
    presetForCron,
    reviewReason,
    selectableRelatives,
    shownStatusOf,
    shownStatusOfRun,
    STATUS_ORDER,
    TITLE_MAX,
    titleFromText,
    toTaskPayload,
    validateTaskForm,
    workerOf,
    workerOfAssignee,
} from "./task-board";
import { waitParts } from "./wait-after-run";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const ZONE = "Europe/Berlin";

const task = (id: string, overrides: Partial<BoardTask> = {}): BoardTask => {
    return {
        _id: id as Id<"tasks">,
        attemptCount: 0,
        codingAgent: null,
        computerAgent: null,
        computerRun: null,
        createdAt: 1,
        createdBy: null,
        cronExpression: null,
        deliverTo: null,
        dependsOn: [],
        goalId: null,
        instructions: "Do it",
        lastEnd: null,
        lastError: null,
        lastRunNotice: null,
        lastRunThreadId: null,
        lastSkipReason: null,
        lastSkippedAt: null,
        lastSkipNote: null,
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
        revision: "r1",
        runDestination: null,
        schedulePausedByPerson: false,
        schedulePausedReason: null,
        scope: null,
        skillId: null,
        sourceThreadId: null,
        status: "todo",
        successCriteria: null,
        timezone: null,
        timezoneMode: null,
        title: id,
        updatedAt: 1,
        waitAfterRunMinutes: null,
        ...overrides,
    };
};

describe(findAnnounceableTransitions, () => {
    it("announces nothing on the first snapshot", () => {
        expect(findAnnounceableTransitions(undefined, [task("a", { status: "done" })])).toStrictEqual([]);
    });

    it("announces a move into done or needs_review, once", () => {
        const previous = new Map<string, TaskStatus>([
            ["a", "running"],
            ["b", "running"],
            ["c", "done"],
            ["d", "queued"],
        ]);
        const next = [
            task("a", { lastEnd: { by: "computer", how: "done" }, status: "done" }),
            task("b", { status: "needs_review" }),
            task("c", { status: "done" }),
            task("d", { status: "running" }),
        ];

        expect(findAnnounceableTransitions(previous, next)).toStrictEqual([
            { status: "finished", taskId: "a", title: "a" },
            { status: "needs_review", taskId: "b", title: "b" },
        ]);
    });

    it("does not announce a task that is new since the last snapshot", () => {
        expect(findAnnounceableTransitions(new Map(), [task("fresh", { status: "done" })])).toStrictEqual([]);
    });
});

describe(shownStatusOf, () => {
    const computerAgent = { agentKey: "claude" } as never;

    it.each<[string, Partial<BoardTask>, string]>([
        ["a result nobody checked", { computerAgent, lastEnd: { by: "computer", how: "done" }, status: "done" }, "finished"],
        ["the same, of a task that went to the chat agent since", { lastEnd: { by: "computer", how: "done" }, status: "done" }, "finished"],
        ["a checked result, of a task that went to a computer since", { computerAgent, lastEnd: { by: "chat", how: "done" }, status: "done" }, "done"],
        ["one a person approved", { computerAgent, status: "done" }, "done"],
        ["a task that is free after a run that was stopped", { lastEnd: { by: "computer", how: "stopped" }, status: "todo" }, "stopped"],
        ["one that failed", { lastEnd: { by: "computer", how: "failed" }, status: "failed" }, "failed"],
    ])("shows %s", (_what, overrides, shown) => {
        expect(shownStatusOf(task("a", overrides))).toBe(shown);
    });

    it("shows a run of the history by the same words", () => {
        const computer = {} as never;

        expect(shownStatusOfRun({ computer, status: "finished" })).toBe("finished");
        expect(shownStatusOfRun({ computer, status: "cancelled" })).toBe("stopped");
        expect(shownStatusOfRun({ computer: null, status: "cancelled" })).toBeUndefined();
        expect(shownStatusOfRun({ computer, status: "error" })).toBeUndefined();
    });
});

describe(workerOf, () => {
    it("names the worker of a task as the form that opens on it does", () => {
        const codingAgent = { agent: "codex", repoUrl: "a/b" } as const;
        const computerAgent = { agentKey: "claude", deviceId: "d1", folderId: "f1" } as never;

        for (const [overrides, worker] of [
            [{}, "chat"],
            [{ codingAgent }, "cloud"],
            [{ computerAgent }, "computer"],
        ] as const) {
            const saved = task("a", overrides);

            expect(workerOf(saved)).toBe(worker);
            expect(workerOfAssignee(getTaskFormDefaults(saved, ZONE).assignee)).toBe(worker);
        }
    });
});

describe(groupByStatus, () => {
    it("puts every task in its status column, newest first, with review first in order", () => {
        const groups = groupByStatus([
            task("a", { status: "done", updatedAt: 1 }),
            task("b", { status: "done", updatedAt: 5 }),
            task("c", { status: "needs_review" }),
        ]);

        expect([...groups.keys()]).toStrictEqual([...STATUS_ORDER]);
        expect(STATUS_ORDER[0]).toBe("needs_review");
        expect(groups.get("done")?.map((entry) => entry._id)).toStrictEqual(["b", "a"]);
        expect(groups.get("needs_review")).toHaveLength(1);
    });
});

describe("task form", () => {
    it("requires a title and instructions and checks the schedule shape", () => {
        const values = { ...getTaskFormDefaults(null, ZONE), cronExpression: "every monday" };

        expect(validateTaskForm(values)).toStrictEqual({ cronExpression: "cronInvalid", instructions: "instructionsRequired", title: "titleRequired" });
        expect(validateTaskForm({ ...values, cronExpression: "0 9 * * 1", instructions: "x", title: "y" })).toStrictEqual({});
    });

    it("sends empty optionals as absent", () => {
        const payload = toTaskPayload({ ...getTaskFormDefaults(null, ZONE), instructions: "  Do it  ", title: " T " });

        expect(payload).toStrictEqual({
            codingAgent: undefined,
            computerAgent: undefined,
            cronExpression: undefined,
            dependsOn: [],
            goalId: undefined,
            instructions: "Do it",
            maxRepairRounds: 2,
            model: undefined,
            parentTaskId: undefined,
            precheck: null,
            projectId: undefined,
            reasoningEffort: undefined,
            runDestination: undefined,
            scope: null,
            skillId: undefined,
            successCriteria: undefined,
            title: "T",
            waitAfterRunMinutes: null,
        });
    });

    it("sends a task to the chosen agent on a computer without what only our own runs know, and takes a saved one away again", () => {
        const computer = { agentKey: "claude", deviceId: "d1", folderId: "f1" };
        const names = { agentLabel: "Claude Code", deviceName: "Laptop", folderLabel: "neore" };
        const saved = task("a", { computerAgent: { ...computer, ...names } as never, model: "m", scope: { tools: [] } });
        const values = getTaskFormDefaults(saved, ZONE);

        expect(values).toMatchObject({ assignee: "computer", computer });
        expect(toTaskPayload({ ...values, projectId: "p1" as Id<"projects">, repoUrl: "a/b" }, { saved })).toMatchObject({
            codingAgent: undefined,
            computerAgent: computer,
            model: undefined,
            precheck: null,
            projectId: undefined,
            scope: null,
        });
        expect(toTaskPayload({ ...values, assignee: "chat" }, { saved }).computerAgent).toBeNull();
        expect(toTaskPayload({ ...values, assignee: "chat" }, {}).computerAgent).toBeUndefined();
        // No repository is asked for, and an agent has to be chosen.
        expect(validateTaskForm(values)).toStrictEqual({});
        expect(validateTaskForm({ ...values, computer: undefined })).toStrictEqual({ computer: "computerRequired" });
    });

    it("keeps a wait after each run through an edit, removes it with the repeat, and refuses one out of range", () => {
        const values = getTaskFormDefaults(task("a", { precheck: { sources: [{ kind: "page", url: "https://a.test" }] }, waitAfterRunMinutes: 120 }), ZONE);

        // No zone and no cron go with it, and it repeats, so it keeps its check.
        expect(toTaskPayload(values)).toMatchObject({ cronExpression: undefined, precheck: { sources: [{ kind: "page" }] }, waitAfterRunMinutes: 120 });
        expect(toTaskPayload(values)).not.toHaveProperty("timezone");
        expect(toTaskPayload({ ...values, waitAfterRunMinutes: undefined })).toMatchObject({ precheck: null, waitAfterRunMinutes: null });
        expect(validateTaskForm(values)).toStrictEqual({});

        for (const waitAfterRunMinutes of [14, 15.5, NaN, 365 * 24 * 60 + 1]) {
            expect(validateTaskForm({ ...values, waitAfterRunMinutes })).toStrictEqual({ waitAfterRunMinutes: "waitInvalid" });
        }
    });

    it.each([
        [90, { amount: 90, unit: "minutes" }],
        [120, { amount: 2, unit: "hours" }],
        [2880, { amount: 2, unit: "days" }],
    ])("shows a wait of %i minutes in the largest unit that fits", (minutes, parts) => {
        expect(waitParts(minutes)).toStrictEqual(parts);
    });

    it("keeps the zone a handed-over schedule was written in, not the person's own", () => {
        const handedOver = getTaskFormDefaults(null, "Europe/Berlin", null, { cronExpression: "0 2 * * *", timezone: "Asia/Tokyo" });

        expect(handedOver).toMatchObject({ cronExpression: "0 2 * * *", timezone: "Asia/Tokyo", timezoneMode: "fixed" });
    });

    it("sends the zone a new schedule starts in, and on an edit only a zone the person changed", () => {
        const zoneOf = (...args: Parameters<typeof toTaskPayload>) => {
            const { timezone, timezoneMode } = toTaskPayload(...args);

            return { timezone, timezoneMode };
        };
        const kept = { timezone: undefined, timezoneMode: undefined };
        const fresh = { ...getTaskFormDefaults(null, ZONE), cronExpression: "0 9 * * 1" };

        expect(zoneOf(fresh)).toStrictEqual({ timezone: ZONE, timezoneMode: undefined });
        expect(zoneOf({ ...fresh, timezoneMode: "follow" })).toStrictEqual({ timezone: undefined, timezoneMode: "follow" });

        // A task saved before schedules had a zone runs in UTC: the form says so, and saving another change keeps it there.
        const legacy = task("a", { cronExpression: "0 9 * * 1" });
        const edited = getTaskFormDefaults(legacy, ZONE);

        expect(edited.timezone).toBe("UTC");
        expect(zoneOf(edited, { saved: legacy })).toStrictEqual(kept);
        expect(zoneOf({ ...edited, timezone: ZONE }, { saved: legacy }).timezone).toBe(ZONE);

        const following = task("b", { cronExpression: "0 9 * * 1", timezone: ZONE, timezoneMode: "follow" });
        const followed = getTaskFormDefaults(following, ZONE);

        expect(zoneOf(followed, { saved: following })).toStrictEqual(kept);
        expect(zoneOf({ ...followed, timezoneMode: "fixed" }, { saved: following }).timezone).toBe(ZONE);

        // A one-off task that starts to repeat has no zone to keep.
        const oneOff = task("c");

        const repeating = { ...getTaskFormDefaults(oneOff, ZONE), cronExpression: "0 9 * * 1" };

        expect(zoneOf(repeating, { saved: oneOff }).timezone).toBe(ZONE);
    });

    it("refuses a zone the runtime does not know, only while it is used", () => {
        const values = { ...getTaskFormDefaults(null, "Mars/Base"), instructions: "x", title: "y" };

        expect(validateTaskForm({ ...values, cronExpression: "0 9 * * 1" })).toStrictEqual({ timezone: "timezoneUnknown" });
        expect(validateTaskForm({ ...values, cronExpression: "0 9 * * 1", timezoneMode: "follow" })).toStrictEqual({});
        expect(validateTaskForm(values)).toStrictEqual({});
    });

    it("sends the destination, effort and project a recurring task keeps", () => {
        const payload = toTaskPayload({
            ...getTaskFormDefaults(null, ZONE),
            cronExpression: "0 9 * * 1",
            instructions: "Report",
            projectId: "project1" as never,
            reasoningEffort: 75,
            runDestination: "fresh_context",
            title: "T",
        });

        expect(payload).toMatchObject({ projectId: "project1", reasoningEffort: 75, runDestination: "fresh_context" });
        // A model that does not reason (or none) sends no effort; one the catalog does not list keeps it.
        expect(effortAppliesTo(undefined, undefined)).toBe(false);
        expect(effortAppliesTo("model-a", { filterCapabilities: [] })).toBe(false);
        expect(effortAppliesTo("model-a", { filterCapabilities: ["reasoning"] })).toBe(true);
        expect(effortAppliesTo("model-hidden", undefined)).toBe(true);
        expect(toTaskPayload({ ...getTaskFormDefaults(null, ZONE), reasoningEffort: 75 }, { effortApplies: false }).reasoningEffort).toBeUndefined();
        expect(getTaskFormDefaults(task("a", { runDestination: "continue_thread" }), ZONE).runDestination).toBe("continue_thread");
        expect(getTaskFormDefaults(null, ZONE).runDestination).toBe("new_thread");
    });

    it("sends the limits of a task, an empty list included, and none for a coding agent, which takes none", () => {
        const limited = getTaskFormDefaults(task("a", { scope: { tools: [] } }), ZONE);

        expect(toTaskPayload(limited).scope).toStrictEqual({ tools: [] });
        expect(toTaskPayload({ ...limited, assignee: "codex" }).scope).toBeNull();
        // Switched off in the form: `null` removes what is saved, where leaving it out would keep it.
        expect(toTaskPayload({ ...limited, scope: { tools: undefined } }).scope).toBeNull();
    });

    it("sends what a repeating task checks first, and `null` where it cannot have a check, which removes the saved one", () => {
        const precheck = { sources: [{ kind: "page" as const, url: "https://example.com" }] };
        const values = getTaskFormDefaults(task("a", { cronExpression: "0 9 * * 1", precheck }), ZONE);

        expect(toTaskPayload(values).precheck).toStrictEqual(precheck);
        expect(toTaskPayload({ ...values, assignee: "codex" }).precheck).toBeNull();
        expect(toTaskPayload({ ...values, cronExpression: "" }).precheck).toBeNull();
        expect(toTaskPayload({ ...values, precheck: { ...values.precheck, enabled: false } }).precheck).toBeNull();
    });

    it("requires a repository for a coding-agent assignee", () => {
        const values = { ...getTaskFormDefaults(null, ZONE), assignee: "claude_code" as const, instructions: "Fix it", title: "T" };

        expect(validateTaskForm(values)).toStrictEqual({ repoUrl: "repoRequired" });
        expect(validateTaskForm({ ...values, repoUrl: "not a repo" })).toStrictEqual({ repoUrl: "repoInvalid" });
        expect(validateTaskForm({ ...values, repoUrl: "anolilab/neore" })).toStrictEqual({});
        expect(validateTaskForm({ ...values, assignee: "chat" })).toStrictEqual({});
    });

    it("sends a coding-agent assignee without skill or model", () => {
        const payload = toTaskPayload({
            ...getTaskFormDefaults(null, ZONE),
            assignee: "codex",
            branch: " ",
            instructions: "Fix it",
            model: "some-model",
            openPr: true,
            projectId: "project1" as never,
            reasoningEffort: 100,
            repoUrl: " anolilab/neore ",
            runDestination: "continue_thread",
            skillId: "skill1" as never,
            title: "T",
        });

        expect(payload.codingAgent).toStrictEqual({ agent: "codex", branch: undefined, openPr: true, repoUrl: "anolilab/neore" });
        expect(payload.skillId).toBeUndefined();
        expect(payload.model).toBeUndefined();
        expect(payload.reasoningEffort).toBeUndefined();
        expect(payload.projectId).toBeUndefined();
        expect(payload.runDestination).toBeUndefined();
    });

    it("recognises schedule presets", () => {
        expect(presetForCron("")).toBe("none");
        expect(presetForCron("0 9 * * 1")).toBe("weekly");
        expect(presetForCron("15 3 * * *")).toBe("custom");
        // Any choice of days or hours the fields can show, not only the one they start with.
        expect(presetForCron("30 7 1,15 * *")).toBe("monthly");
        expect(presetForCron("0 22-23,0-6 * * *")).toBe("window");
        expect(looksLikeCron("15 3 * * *")).toBe(true);
        expect(looksLikeCron("1-5/2 * * * *")).toBe(false);
    });

    it("never offers a task itself or its descendants as a relative", () => {
        const tasks = [
            task("root"),
            task("child", { parentTaskId: "root" as Id<"tasks"> }),
            task("grandchild", { parentTaskId: "child" as Id<"tasks"> }),
            task("other"),
        ];

        expect(selectableRelatives(tasks, "root" as Id<"tasks">).map((entry) => entry._id)).toStrictEqual(["other"]);
        expect(selectableRelatives(tasks, undefined)).toHaveLength(4);
    });
});

describe(reviewReason, () => {
    it("reads an error run behind a review as an unchecked answer", () => {
        expect(reviewReason([{ status: "error" }, { status: "failed" }])).toBe("unverified");
    });

    it("reads anything else, or no runs yet, as a verifier that did not pass", () => {
        expect(reviewReason([{ status: "failed" }, { status: "error" }])).toBe("not_passed");
        expect(reviewReason([])).toBe("not_passed");
        expect(reviewReason(undefined)).toBe("not_passed");
    });
});

describe("titleFromText", () => {
    it("never ends a title on half an emoji", () => {
        const title = titleFromText(`${"a".repeat(TITLE_MAX - 1)}😀 and more`);

        expect(title).not.toMatch(LONE_SURROGATE);
        expect(title.length).toBeLessThanOrEqual(TITLE_MAX);
    });
});
