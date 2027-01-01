/**
 * Guard: every way a run is assembled, or a coding agent that approves its own tools is started, is held to the organization's
 * thread mode ceiling (`maxThreadMode`).
 *
 * A new caller fails here until it is added on purpose, with the reason it is held:
 * - a run's tools are built only by `buildAgentTools`, which reads the mode through `getThreadPermissionMode` (a chat) or the
 *   ceiling itself (headless, no chat), so a new caller of it needs nothing more, but a new way to assemble tools would;
 * - an agent on a paired computer starts only through a path that asks `hostOrganizationRefusal`, which refuses under a
 *   `supervised` ceiling (`organizationAllowsUnattendedRuns`);
 * - a cloud coding agent starts only from the chat tool (always asks under the ceiling) or from a task (refused at its claim).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { SELF_APPROVING_AGENT_BUILTINS } from "../chat/lib/tool-permissions";

const LUNORA_ROOT = join(__dirname, "..");

const sourceFiles = (directory: string): string[] =>
    readdirSync(directory).flatMap((entry) => {
        if (entry === "node_modules" || entry === "_generated") {
            return [];
        }

        const path = join(directory, entry);

        if (statSync(path).isDirectory()) {
            return sourceFiles(path);
        }

        return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
    });

const SOURCES = sourceFiles(LUNORA_ROOT).map((path) => {
    return { path: relative(LUNORA_ROOT, path), text: readFileSync(path, "utf8") };
});

const filesCalling = (needle: string): string[] =>
    SOURCES.filter((file) => file.text.includes(needle))
        .map((file) => file.path)
        .toSorted((a, b) => a.localeCompare(b));

const textOf = (path: string): string => SOURCES.find((file) => file.path === path)?.text ?? "";

describe("the thread mode ceiling holds every run and every self-approving coding agent", () => {
    it("assembles a run's tools in four places only, each reading the mode or the ceiling through buildAgentTools", () => {
        expect(filesCalling("buildAgentTools(")).toStrictEqual(["chat/execute.ts", "chat/group/run.ts", "chat/lib/agent-run.ts", "chat/lib/headless-run.ts"]);
    });

    it("opens an agent on a paired computer in four places only, each behind the organization's refusal", () => {
        // Two of the four go through the wrapper beside it, which takes back the row of a refused start.
        expect(filesCalling("openHostSession(")).toStrictEqual(["acp/lib/start-session.ts", "acp/remote.ts", "sub-agents/functions.ts"]);
        expect(filesCalling("openHostSessionOrNone(")).toStrictEqual(["acp/lib/session-reopen.ts", "acp/switch.ts"]);

        expect(textOf("acp/remote.ts")).toContain("hostOrganizationRefusal(");
        expect(textOf("acp/switch.ts")).toContain("hostOrganizationRefusal");
        // A move into a worktree switches from a scheduled job through `acp/switch.ts`, and the job asks again itself.
        expect(textOf("acp/move.ts")).toContain("hostOrganizationRefusalCode(");
        // A chat whose agent never opened is reopened by a send, which asks first.
        expect(textOf("acp/send.ts")).toContain("hostOrganizationRefusalCode(");
        expect(textOf("sub-agents/functions.ts")).toContain("hostOrganizationRefusal(");
        // Both starts from Develop, a guide and the work on an issue, ask in the one check they share.
        expect(textOf("source-control/host-turn.ts")).toContain("hostOrganizationRefusal(");
        expect(filesCalling("startHostTurn(")).toStrictEqual(["source-control/guide-host.ts", "source-control/issue-work.ts"]);
        expect(textOf("source-control/guide-host.ts")).toContain("checkHostTarget(");
        expect(textOf("source-control/issue-work.ts")).toContain("checkHostTarget(");
    });

    it("refuses under a supervised ceiling in the one place that decides it", () => {
        expect(textOf("acp/lib/organization-cap.ts")).toContain("organizationAllowsUnattendedRuns(");
        expect(textOf("tasks/claim.ts")).toContain("organizationAllowsUnattendedRuns(");
        // Every claim of a task's round asks it there: that of our own runs, and the start on a person's computer.
        expect(filesCalling("admitRound(")).toStrictEqual(["tasks/computer-start.ts", "tasks/internal.ts"]);
        expect(textOf("source-control/pr-watch-wake.ts")).toContain("organizationAllowsUnattendedRuns(");
    });

    it("starts a cloud coding agent in three places only: the chat tool, a task and a person's own fix button", () => {
        expect(filesCalling("coding_agents.functions.createRun")).toStrictEqual(["chat/tools/delegate-to-coding-agent.ts", "tasks/execute.ts"]);
        expect(filesCalling("insertRun(")).toStrictEqual(["coding-agents/functions.ts"]);
    });

    it("keeps the chat tool asking under the ceiling", () => {
        expect(SELF_APPROVING_AGENT_BUILTINS.has("delegateToCodingAgent")).toBe(true);
    });
});
