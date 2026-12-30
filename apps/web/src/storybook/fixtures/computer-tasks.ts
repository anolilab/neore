/** Tasks that a coding agent on the person's own computer works on, and the computers they can go to. */
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";

import { ago, DAY, HOUR, MINUTE } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { boardTask } from "./library";

type Devices = ReturnOf<typeof api.devices.functions.listDevices>;
type Runs = ReturnOf<typeof api.tasks.functions.getTaskRuns>;

const LAPTOP = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    deviceId: "device_laptop",
    deviceName: "Ada's MacBook Pro",
    folderId: "storefront",
    folderLabel: "storefront",
};

/** One pair that can be started, and one for each thing that can stand in the way. */
export const COMPUTERS = [
    {
        _id: "device_laptop",
        acpOffers: [
            { agentKey: "claude", agentLabel: "Claude Code", folderId: "storefront", folderLabel: "storefront", unattended: true, worktreesLeft: 2 },
            { agentKey: "codex", agentLabel: "Codex", folderId: "storefront", folderLabel: "storefront", unattended: false, worktreesLeft: 2 },
            { agentKey: "claude", agentLabel: "Claude Code", folderId: "notes", folderLabel: "notes", unattended: true, worktreeRefusal: "worktrees_off" },
        ],
        appVersion: "1.24.0",
        createdAt: ago(60 * DAY),
        lastSeenAt: ago(MINUTE),
        name: "Ada's MacBook Pro",
        platform: "macos",
        toolNames: [],
        updateRequired: false,
    },
    {
        _id: "device_studio",
        acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "api", folderLabel: "api", unattended: true, worktreesLeft: 9 }],
        appVersion: "1.24.0",
        createdAt: ago(30 * DAY),
        lastSeenAt: ago(3 * DAY),
        name: "Studio desktop",
        platform: "linux",
        toolNames: [],
        updateRequired: false,
    },
] as unknown as Devices;

const nightly = (overrides: Parameters<typeof boardTask>[0]) =>
    boardTask({
        attemptCount: 4,
        computerAgent: LAPTOP,
        cronExpression: "0 2 * * *",
        instructions: "Update the packages of the shop, run its tests, and say what changed.",
        nextRunAt: ago(-14 * HOUR),
        timezone: "Europe/Berlin",
        timezoneMode: "fixed",
        ...overrides,
    });

const BOARD = {
    goals: [],
    tasks: [
        nightly({
            _id: "task_waits_person",
            computerRun: { state: "waiting_for_person", threadId: "thread_1", until: ago(-22 * MINUTE) },
            status: "running",
            title: "Nightly package update",
        }),
        nightly({ _id: "task_runs", computerRun: { state: "running", threadId: "thread_2" }, status: "running", title: "Check the broken links" }),
        nightly({
            _id: "task_waits_computer",
            computerRun: { reason: "computer_offline", state: "waiting_for_computer", until: ago(-9 * MINUTE) },
            status: "queued",
            title: "Sort the inbox folder",
        }),
        nightly({
            _id: "task_done",
            lastSkippedAt: ago(2 * DAY),
            lastSkipReason: "computer_offline",
            resultSummary: "Updated 12 packages. All tests pass. Two major versions are left for you to decide on.",
            status: "done",
            title: "Update the shop's packages",
        }),
    ],
} as unknown as ReturnOf<typeof api.tasks.functions.getTaskBoard>;

const run = (id: string, age: number, overrides: object): Runs[number] =>
    ({
        _id: id,
        completedAt: ago(age - 10 * MINUTE),
        computer: { agentLabel: LAPTOP.agentLabel, counts: null, deviceName: LAPTOP.deviceName, folderLabel: LAPTOP.folderLabel },
        error: null,
        finalAnswer: null,
        origin: "schedule",
        round: 0,
        scope: null,
        skipped: null,
        startedAt: ago(age),
        status: "finished",
        threadId: `thread_${id}`,
        unavailableTools: null,
        verdict: null,
        ...overrides,
    }) as unknown as Runs[number];

const counted = (counts: object) => {
    return { computer: { agentLabel: LAPTOP.agentLabel, counts, deviceName: LAPTOP.deviceName, folderLabel: LAPTOP.folderLabel } };
};

const RUNS: Runs = [
    run("r1", 10 * HOUR, counted({ changed: 4, placesLeft: 2, placesTaken: 8, runLater: 1 })),
    run("r2", 2 * DAY, { computer: null, skipped: { count: 3, lastAt: ago(DAY), reason: "computer_offline" }, status: "skipped", threadId: null }),
    run("r3", 5 * DAY, {
        error: "The agent asked something and nobody answered for 30 minutes, so the run was stopped. The chat can go on.",
        origin: "manual",
        status: "cancelled",
    }),
    run("r4", 6 * DAY, counted({ changed: 0, placesLeft: 3, placesTaken: 7, runLater: 0 })),
];

export const computerTasksFixtures = (computers: Devices = COMPUTERS): LunoraFixture[] => [
    lunora(api.tasks.functions.getTaskBoard, BOARD),
    lunora(api.tasks.functions.listTaskSkillOptions, []),
    lunora(api.tasks.functions.getTaskRuns, RUNS),
    lunora(api.tasks.suggestions.listTaskSuggestions, []),
    lunora(api.devices.functions.listDevices, computers),
];
