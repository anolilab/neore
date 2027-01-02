import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isPushEventOn, pushEventOf } from "./push-events";

const NOTIFICATION_TYPE_UNION = /export const vNotificationType = v\.union\(([^;]*?)\);/su;
const LITERAL = /v\.literal\("(\w+)"\)/gu;
const byName = (a: string, b: string): number => a.localeCompare(b);

describe("pushEventOf", () => {
    it("puts a run that waits for the person under input, whatever its outcome", () => {
        for (const type of ["tool_approval", "ask_user", "input_needed", "secret_request"]) {
            expect(pushEventOf(type, undefined)).toBe("input");
            expect(pushEventOf(type, "success")).toBe("input");
            expect(pushEventOf(type, "failure")).toBe("input");
        }
    });

    it("puts a round that waits for the person under input even though its outcome reads failure", () => {
        expect(pushEventOf("task", "failure", true)).toBe("input");
        expect(pushEventOf("task", "failure", false)).toBe("failed");
        expect(pushEventOf("task", "failure")).toBe("failed");
    });

    it("puts no run that was stopped, skipped or never started under failed", () => {
        expect(pushEventOf("task", "stopped")).toBe("input");
        expect(pushEventOf("task", "waiting")).toBe("input");
        expect(pushEventOf("task", "skipped")).toBe("finished");
        expect(pushEventOf("task", "skipped", true)).toBe("input");
    });

    it("puts a run's result under finished or failed by its outcome", () => {
        for (const type of ["task", "trigger", "coding_agent", "eval", "sub_agent"]) {
            expect(pushEventOf(type, "success")).toBe("finished");
            expect(pushEventOf(type, "failure")).toBe("failed");
        }
    });

    it("leaves a run result with no outcome unclassified, so it is always pushed", () => {
        expect(pushEventOf("task", undefined)).toBeUndefined();
    });

    it("leaves every other notification unclassified, so it is always pushed", () => {
        for (const type of [
            "archived_chats",
            "task_stuck",
            "daily_brief",
            "usage_alert",
            "device_paired",
            "review_request",
            "pull_request_watch",
            "connector_sign_in",
            "chat_import",
            "data_export",
        ]) {
            expect(pushEventOf(type, undefined)).toBeUndefined();
            expect(pushEventOf(type, "success")).toBeUndefined();
            expect(pushEventOf(type, "failure")).toBeUndefined();
        }
    });

    it("classifies every notification type or leaves it out on purpose, so a new type is decided here", () => {
        const source = readFileSync(join(import.meta.dirname, "validators.ts"), "utf8");
        const block = NOTIFICATION_TYPE_UNION.exec(source)?.[1] ?? "";
        const declared = [...block.matchAll(LITERAL)].map((match) => match[1] ?? "");
        const classified = [
            "ask_user",
            "coding_agent",
            "eval",
            "input_needed",
            "secret_request",
            "sub_agent",
            "task",
            "teammate_message",
            "tool_approval",
            "trigger",
        ];
        const always = [
            "archived_chats",
            "chat_import",
            "command_ended",
            "connector_sign_in",
            "daily_brief",
            "data_export",
            "device_paired",
            "pull_request_watch",
            "review_request",
            "task_stuck",
            "usage_alert",
        ];

        expect(declared.toSorted(byName)).toStrictEqual([...classified, ...always].toSorted(byName));
    });
});

describe("isPushEventOn", () => {
    it("is on for an account that never chose, and for a null switch", () => {
        expect(isPushEventOn(undefined, "finished")).toBe(true);
        expect(isPushEventOn(null, "input")).toBe(true);
        expect(isPushEventOn({}, "failed")).toBe(true);
        expect(isPushEventOn({ pushFinishedEnabled: null }, "finished")).toBe(true);
    });

    it("is off only for an explicit false, and only for its own event", () => {
        const settings = { pushFinishedEnabled: false };

        expect(isPushEventOn(settings, "finished")).toBe(false);
        expect(isPushEventOn(settings, "failed")).toBe(true);
        expect(isPushEventOn(settings, "input")).toBe(true);
    });
});
