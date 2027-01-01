/** Tasks that a coding agent on the person's own computer works on, and the computers they can go to. */
import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";

import { ago, DAY, HOUR, MINUTE } from "../clock";
import type { LunoraFixture } from "../lunora";
import { lunora } from "../lunora";
import { boardTask } from "./library";

type Devices = ReturnOf<typeof api.devices.functions.listDevices>;
type Runs = ReturnOf<typeof api.tasks.functions.getTaskRuns>;

export const LAPTOP = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    deviceId: "device_laptop",
    deviceName: "Ada's MacBook Pro",
    folderId: "storefront",
    folderLabel: "storefront",
};

/** 02:00 in Berlin on the day of the stories. */
const LAST_SLOT = ago(11 * HOUR);

/** One pair that can be started, and one for each thing that can stand in the way. */
export const COMPUTERS = [
    {
        _id: "device_laptop",
        acpOffers: [
            {
                agentKey: "claude",
                agentLabel: "Claude Code",
                folderId: "storefront",
                folderLabel: "storefront",
                unattended: true,
                unattendedOthers: true,
                worktreesLeft: 2,
            },
            {
                agentKey: "codex",
                agentLabel: "Codex",
                folderId: "storefront",
                folderLabel: "storefront",
                othersRefusal: "switch_off",
                unattended: false,
                unattendedRefusal: "switch_off",
                worktreesLeft: 2,
            },
            {
                agentKey: "claude",
                agentLabel: "Claude Code",
                folderId: "notes",
                folderLabel: "notes",
                othersRefusal: "worktrees_off",
                unattended: true,
                unattendedRefusal: "worktrees_off",
                worktreeRefusal: "worktrees_off",
            },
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
        acpOffers: [
            {
                agentKey: "claude",
                agentLabel: "Claude Code",
                folderId: "api",
                folderLabel: "api",
                othersRefusal: "others_off",
                unattended: true,
                worktreesLeft: 9,
            },
        ],
        appVersion: "1.24.0",
        createdAt: ago(30 * DAY),
        lastSeenAt: ago(3 * DAY),
        name: "Studio desktop",
        platform: "linux",
        toolNames: [],
        updateRequired: false,
    },
] as unknown as Devices;

/** The same computers after the person switched the laptop's pairs off. */
export const SWITCHED_OFF: Devices = COMPUTERS.map((computer) => {
    return computer._id === "device_laptop"
        ? { ...computer, acpOffers: computer.acpOffers?.map((offer) => ({ ...offer, unattended: false, unattendedRefusal: "switch_off" })) }
        : computer;
});

/** In the words of the backend, as every reason here: its own test compares them (`acp/lib/run-limits.test.ts`). */
export const UNANSWERED = "The agent asked something and nobody answered for 30 minutes, so the run was stopped. The chat can go on.";

/** The same without the laptop. */
export const LAPTOP_REMOVED = COMPUTERS.filter((computer) => computer._id !== "device_laptop");

const nightly = (overrides: Parameters<typeof boardTask>[0]) =>
    boardTask({
        attemptCount: 4,
        computerAgent: LAPTOP,
        cronExpression: "0 2 * * *",
        instructions: "Look for pages of the shop's docs that are out of date, correct them, and say what changed.",
        nextRunAt: LAST_SLOT + DAY,
        timezone: "Europe/Berlin",
        timezoneMode: "fixed",
        ...overrides,
    });

const BOARD = {
    goals: [
        {
            _id: "goal_shop",
            createdAt: ago(30 * DAY),
            description: "What nobody gets to during the day.",
            progress: { blocked: 0, done: 1, failed: 0, inProgress: 2, needsReview: 0, percent: 20, total: 5, unchecked: 1 },
            revision: "1",
            status: "active",
            successCriteria: null,
            title: "Keep the shop in order",
            updatedAt: ago(HOUR),
        },
    ],
    tasks: [
        nightly({
            _id: "task_waits_person",
            computerRun: { answerIn: "window", state: "waiting_for_person", threadId: "thread_1", until: ago(-22 * MINUTE) },
            status: "running",
            title: "Read the new support mails",
        }),
        nightly({
            _id: "task_question",
            computerRun: { answerIn: "chat", state: "waiting_for_person", threadId: "thread_5", until: ago(-12 * MINUTE) },
            status: "running",
            title: "Draft the release notes",
        }),
        nightly({
            _id: "task_stopped",
            lastEnd: { by: "computer", how: "stopped" },
            lastError: UNANSWERED,
            status: "todo",
            title: "Tidy the old branches",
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
            lastEnd: { by: "computer", how: "done" },
            lastSkippedAt: LAST_SLOT - DAY,
            lastSkipReason: "computer_offline",
            resultSummary:
                "Corrected three pages and the script that builds them. I did not run it: commands wait for you. One question about the prices is left for you.",
            status: "done",
            title: "Correct the shop's docs",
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
    run("r1", 11 * HOUR, counted({ changed: 4, placesLeft: 2, placesTaken: 8, runLater: 1 })),
    run("r2", 11 * HOUR + 3 * DAY, {
        computer: null,
        skipped: { count: 3, lastAt: LAST_SLOT - DAY, reason: "computer_offline" },
        status: "skipped",
        threadId: null,
    }),
    run("r3", 4 * DAY, {
        ...counted({ changed: 2, placesLeft: 2, placesTaken: 8, runLater: 0 }),
        error: UNANSWERED,
        origin: "manual",
        status: "cancelled",
    }),
    run("r4", 11 * HOUR + 4 * DAY, counted({ changed: 0, placesLeft: 3, placesTaken: 7, runLater: 0 })),
];

export const computerTasksFixtures = (computers: Devices | (() => Devices) = COMPUTERS): LunoraFixture[] => [
    lunora(api.tasks.functions.getTaskBoard, BOARD),
    lunora(api.tasks.functions.listTaskSkillOptions, []),
    lunora(api.tasks.functions.getTaskRuns, RUNS),
    lunora(api.tasks.suggestions.listTaskSuggestions, []),
    lunora(api.devices.functions.listDevices, computers),
];
