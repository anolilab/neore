import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ATTEMPT_REASONS } from "./auth-document";
import {
    ACP_AUTH_TOOLS,
    MAX_DEVICE_SERVERS,
    MAX_WAKE_OUTPUT_BYTES,
    MAX_WAKES_PER_THREAD,
    MIN_AUTH_PROTOCOL,
    MIN_CHECKPOINT_PROTOCOL,
    MIN_COMMIT_PLAN_PROTOCOL,
    MIN_COMMIT_PROTOCOL,
    MIN_COMPUTER_SKILLS_PROTOCOL,
    MIN_CONTEXT_PROTOCOL,
    MIN_DEVICE_PROTOCOL,
    MIN_FILES_PROTOCOL,
    MIN_HANDOFF_PROTOCOL,
    MIN_KEY_START_PROTOCOL,
    MIN_START_BRANCH_PROTOCOL,
    MIN_RESUMED_ALLOW_PROTOCOL,
    MIN_STEER_EVENT_PROTOCOL,
    MIN_STEER_PROTOCOL,
    MIN_MOVE_PROTOCOL,
    MIN_WORKTREE_COMMIT_PROTOCOL,
    MIN_RETIRE_PROTOCOL,
    MIN_UNATTENDED_PROTOCOL,
    MIN_USAGE_PROTOCOL,
    MIN_ASKING_START_PROTOCOL,
    MIN_START_MODEL_PROTOCOL,
    MIN_WORKTREE_ONLY_PROTOCOL,
    MIN_WORKTREE_PROTOCOL,
    NO_SUCH_JOB_ERROR,
    WAKE_DEFAULT_MINUTES,
    WAKE_MAX_MINUTES,
    WAKE_REPORT_KEPT_MS,
} from "./constants";
import { SHELL_JOB_LIFETIME_MS, SHELL_SERVER_LIFETIME_MS } from "./jobs";
import { COMPUTER_SKILL_FOLDERS, MAX_COMPUTER_SKILLS_PER_READ } from "./computer-skill-names";
import {
    isAuthCapable,
    isCheckpointCapable,
    isRetireCapable,
    isUnattendedCapable,
    isUsageCapable,
    isAskingStartCapable,
    isBlockUndoCapable,
    isStartModelCapable,
    isComputerSkillsCapable,
    isHandoffCapable,
    isKeyStartCapable,
    isStartBranchCapable,
    isResumedAllowCapable,
    isSteerCapable,
    isSteerReporting,
    isMoveCapable,
    isWorktreeCapable,
    isWorktreeCommitCapable,
    worktreeRefusalOf,
} from "./state";

const REPORTED = /pub const BACKEND_PROTOCOL_VERSION: u32 = (\d+);/;
const RUST_REASONS = /pub const REASONS: \[&str; \d+\] = \[([^\]]*)\]/u;
const FOLDER_ID = /id: "([a-z]+)"/gu;
const QUOTED_WORD = /"([a-z_]+)"/gu;
const rust = (name: string): string => readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src", name), "utf8");
const alphabetical = (left: string, right: string): number => left.localeCompare(right);

describe("background command errors", () => {
    it("matches the sentence the computer answers with, so the job is forgotten only for that one", () => {
        const jobs = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/jobs.rs"), "utf8");

        expect(jobs).toContain(`"${NO_SUCH_JOB_ERROR}"`);
    });

    it("counts and times them as the computer does", () => {
        const jobs = rust("jobs.rs");

        expect(jobs).toContain(`pub const MAX_RUNNING: usize = ${String(MAX_DEVICE_SERVERS)};`);
        expect(jobs).toContain(`pub const LIFETIME: Duration = Duration::from_secs(${String(SHELL_JOB_LIFETIME_MS / 60_000)} * 60);`);
        expect(jobs).toContain(`pub const SERVER_LIFETIME: Duration = Duration::from_secs(${String(SHELL_SERVER_LIFETIME_MS / 3_600_000)} * 60 * 60);`);
    });
});

describe("the limits of a command that wakes its chat", () => {
    it("are the computer's: what is told to the person and when a report is given up depends on them", () => {
        const jobs = rust("jobs.rs");

        expect(jobs).toContain(`pub const MAX_WAKES: usize = ${String(MAX_WAKES_PER_THREAD)};`);
        expect(jobs).toContain(`pub const WAKE_LIFETIME: Duration = Duration::from_secs(${String(WAKE_MAX_MINUTES / 60)} * 60 * 60);`);
        expect(jobs).toContain("pub const WAKE_DEFAULT_LIFETIME: Duration = LIFETIME;");
        expect(WAKE_DEFAULT_MINUTES * 60_000).toBe(SHELL_JOB_LIFETIME_MS);
        expect(jobs).toContain(`const REPORT_KEPT: Duration = Duration::from_secs(${String(WAKE_REPORT_KEPT_MS / 60_000)} * 60);`);
        expect(jobs).toContain(`pub const WAKE_OUTPUT_BYTES: usize = ${String(MAX_WAKE_OUTPUT_BYTES / 1024)} * 1024;`);
    });
});

describe("device protocol floor", () => {
    it("is at or below the protocol the desktop reports to the backend, so no current build is called outdated", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(Number.isSafeInteger(reported)).toBe(true);
        expect(MIN_DEVICE_PROTOCOL).toBeLessThanOrEqual(reported);
    });
});

describe("key start protocol floor", () => {
    it("is the protocol the desktop reports now, on the desktop app itself, and above every one before the envelope was known", () => {
        const reported = Number(REPORTED.exec(rust("envelope.rs"))?.[1]);

        expect(MIN_KEY_START_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_KEY_START_PROTOCOL).toBeGreaterThan(MIN_USAGE_PROTOCOL);
        expect(isKeyStartCapable({ hostProtocol: MIN_KEY_START_PROTOCOL })).toBe(true);
        expect(isKeyStartCapable({ hostProtocol: MIN_KEY_START_PROTOCOL - 1 })).toBe(false);
        expect(isKeyStartCapable({})).toBe(false);
        expect(isKeyStartCapable({ hostProtocol: MIN_KEY_START_PROTOCOL, transport: "headless" })).toBe(false);
        expect(isKeyStartCapable({ hostProtocol: MIN_KEY_START_PROTOCOL, viaDeviceId: "d1" as never })).toBe(false);
    });
});

describe("unattended protocol floor", () => {
    it("is the protocol the desktop reports now, on the desktop app itself, and above every one before the kind was known", () => {
        const reported = Number(REPORTED.exec(rust("envelope.rs"))?.[1]);

        expect(MIN_UNATTENDED_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_UNATTENDED_PROTOCOL).toBeGreaterThan(MIN_USAGE_PROTOCOL);
        expect(MIN_UNATTENDED_PROTOCOL).toBeGreaterThan(MIN_KEY_START_PROTOCOL);
        expect(isUnattendedCapable({ hostProtocol: MIN_UNATTENDED_PROTOCOL })).toBe(true);
        expect(isUnattendedCapable({ hostProtocol: MIN_UNATTENDED_PROTOCOL - 1 })).toBe(false);
        expect(isUnattendedCapable({})).toBe(false);
        expect(isUnattendedCapable({ hostProtocol: MIN_UNATTENDED_PROTOCOL, transport: "headless" })).toBe(false);
        expect(isUnattendedCapable({ hostProtocol: MIN_UNATTENDED_PROTOCOL, viaDeviceId: "d1" as never })).toBe(false);
    });
});

describe("context protocol floor", () => {
    it("is at or below the protocol the desktop reports, so a current build with the switch on is capable", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(MIN_CONTEXT_PROTOCOL).toBeLessThanOrEqual(reported);
    });
});

describe("commit protocol floor", () => {
    it("is at or below the protocol the desktop reports, and above the one before it learned the call", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(MIN_COMMIT_PROTOCOL).toBeLessThanOrEqual(reported);
        // A build that reports protocol 4 does not know `acp_commit`: it must not be handed one.
        expect(MIN_COMMIT_PROTOCOL).toBeGreaterThan(MIN_CONTEXT_PROTOCOL);
    });
});

describe("commit plan protocol floor", () => {
    it("is at or below the protocol the desktop reports, and above the one before it learned the keys", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        expect(MIN_COMMIT_PLAN_PROTOCOL).toBeLessThanOrEqual(reported);
        // A build that has the asking start and no more drops `planToken` and would commit without the check.
        expect(MIN_COMMIT_PLAN_PROTOCOL).toBeGreaterThan(MIN_ASKING_START_PROTOCOL);
    });
});

describe("worktree protocol floor", () => {
    it("is the protocol the desktop release that knows the key reports, and above the one that learned `acp_commit`", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        // Fixed at merge to the number the release that ships worktrees bumps to: a build below it drops the unknown key and starts in the folder.
        expect(MIN_WORKTREE_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_WORKTREE_PROTOCOL).toBeGreaterThan(MIN_COMMIT_PROTOCOL);
    });

    it("counts only the desktop app itself that reported the protocol: not an older one, not an unreported one, not a server, not a machine paired by code", () => {
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL })).toBe(true);
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL + 1 })).toBe(true);
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL - 1 })).toBe(false);
        expect(isWorktreeCapable({})).toBe(false);
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL, transport: "ssh" })).toBe(false);
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL, transport: "headless" })).toBe(false);
        expect(isWorktreeCapable({ hostProtocol: MIN_WORKTREE_PROTOCOL, viaDeviceId: "d1" as never })).toBe(false);
    });
});

describe("worktree commit protocol floor", () => {
    it("is the protocol the desktop release that commits in a worktree reports, and above the one that only starts there", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        // A build that reports 6 starts a thread in a worktree but drops a commit's `worktreeId`, so it would commit in the shared folder.
        expect(MIN_WORKTREE_COMMIT_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_WORKTREE_COMMIT_PROTOCOL).toBeGreaterThan(MIN_WORKTREE_PROTOCOL);
    });

    it("counts only the desktop app itself that reported it: not an older one, not an unreported one, not a server, not a machine paired by code", () => {
        expect(isWorktreeCommitCapable({ hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL })).toBe(true);
        expect(isWorktreeCommitCapable({ hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL - 1 })).toBe(false);
        expect(isWorktreeCommitCapable({})).toBe(false);
        expect(isWorktreeCommitCapable({ hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL, transport: "ssh" })).toBe(false);
        expect(isWorktreeCommitCapable({ hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL, transport: "headless" })).toBe(false);
        expect(isWorktreeCommitCapable({ hostProtocol: MIN_WORKTREE_COMMIT_PROTOCOL, viaDeviceId: "d1" as never })).toBe(false);
    });
});

describe("files protocol floor", () => {
    it("is the protocol of the desktop release that verifies a files ticket, and above the one that learned worktree commits", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        // Fixed at merge to the number the release that ships the view bumps to: a build below it has no ticket check.
        expect(MIN_FILES_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_FILES_PROTOCOL).toBeGreaterThan(MIN_WORKTREE_COMMIT_PROTOCOL);
    });
});

describe("checkpoint protocol floor", () => {
    it("is the protocol of the desktop release that records turns and answers a restore, and not above what that desktop reports", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        // The release that wires checkpoints into turns raised `BACKEND_PROTOCOL_VERSION` to this number: a desktop below it has no `checkpoint` event and
        // never answers `acp_restore`, so a call sent to it would run to its deadline. It stays strictly above the files-view release.
        expect(MIN_CHECKPOINT_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_CHECKPOINT_PROTOCOL).toBeGreaterThan(MIN_FILES_PROTOCOL);
    });

    it("counts only the desktop app itself that reported it: not an older one, not an unreported one, not a server, not a machine paired by code", () => {
        expect(isCheckpointCapable({ hostProtocol: MIN_CHECKPOINT_PROTOCOL })).toBe(true);
        expect(isCheckpointCapable({ hostProtocol: MIN_CHECKPOINT_PROTOCOL - 1 })).toBe(false);
        expect(isCheckpointCapable({})).toBe(false);
        expect(isCheckpointCapable({ hostProtocol: MIN_CHECKPOINT_PROTOCOL, viaDeviceId: "d" as never })).toBe(false);
        expect(isCheckpointCapable({ hostProtocol: MIN_CHECKPOINT_PROTOCOL, transport: "headless" })).toBe(false);
    });
});

describe("block undo capability", () => {
    it("is what the desktop core signs into its manifest, and counts only for the desktop app itself", () => {
        const engine = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/engine.rs"), "utf8");
        const device = { blockUndo: true, hostProtocol: MIN_CHECKPOINT_PROTOCOL };

        expect(engine).toContain('"acpBlockUndo": true');
        expect(isBlockUndoCapable(device)).toBe(true);
        expect(isBlockUndoCapable({ hostProtocol: MIN_CHECKPOINT_PROTOCOL })).toBe(false);
        expect(isBlockUndoCapable({ ...device, hostProtocol: MIN_CHECKPOINT_PROTOCOL - 1 })).toBe(false);
        expect(isBlockUndoCapable({ ...device, transport: "headless" })).toBe(false);
    });
});

describe("move protocol floor", () => {
    it("is the protocol of the desktop release that answers `acp_move`, not above what that desktop reports, and above the checkpoint release", () => {
        const envelope = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8");
        const reported = Number(REPORTED.exec(envelope)?.[1]);

        // A build that reports 9 never signs a result for `acp_move`, so a call sent to it would run to its deadline.
        expect(MIN_MOVE_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_MOVE_PROTOCOL).toBeGreaterThan(MIN_CHECKPOINT_PROTOCOL);
    });

    it("counts only the desktop app itself that reported it: not an older one, not an unreported one, not a server, not a machine paired by code", () => {
        expect(isMoveCapable({ hostProtocol: MIN_MOVE_PROTOCOL })).toBe(true);
        expect(isMoveCapable({ hostProtocol: MIN_MOVE_PROTOCOL - 1 })).toBe(false);
        expect(isMoveCapable({})).toBe(false);
        expect(isMoveCapable({ hostProtocol: MIN_MOVE_PROTOCOL, viaDeviceId: "d" as never })).toBe(false);
        expect(isMoveCapable({ hostProtocol: MIN_MOVE_PROTOCOL, transport: "headless" })).toBe(false);
    });
});

describe("sign-in calls", () => {
    it("name the calls the core knows, and the reasons it signs", () => {
        const calls = rust("acp_call.rs");

        for (const tool of ACP_AUTH_TOOLS) {
            expect(calls).toContain(`"${tool}"`);
        }

        const reasons = RUST_REASONS.exec(rust("acp_auth.rs"))?.[1] ?? "";

        expect([...ATTEMPT_REASONS].toSorted(alphabetical)).toStrictEqual(
            [...reasons.matchAll(QUOTED_WORD)].map((word) => String(word[1])).toSorted(alphabetical),
        );
    });

    it("go only to a computer whose app reports a protocol that answers them, above the move release", () => {
        const reported = Number(REPORTED.exec(rust("envelope.rs"))?.[1]);

        expect(MIN_AUTH_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_AUTH_PROTOCOL).toBeGreaterThan(MIN_MOVE_PROTOCOL);
        expect(isAuthCapable({ hostProtocol: MIN_AUTH_PROTOCOL })).toBe(true);
        expect(isAuthCapable({ hostProtocol: MIN_AUTH_PROTOCOL - 1 })).toBe(false);
        expect(isAuthCapable({})).toBe(false);
        expect(isAuthCapable({ hostProtocol: MIN_AUTH_PROTOCOL, viaDeviceId: "d" as never })).toBe(false);
        expect(isAuthCapable({ hostProtocol: MIN_AUTH_PROTOCOL, transport: "ssh" })).toBe(false);
    });
});

describe("the skills on a computer", () => {
    it("are asked for by the folders and up to the number the computer knows, of an app that answers", () => {
        const source = rust("computer_skills.rs");
        const folders = source.slice(source.indexOf("pub const FOLDERS"), source.indexOf("];"));

        expect([...folders.matchAll(FOLDER_ID)].map(([, id]) => id)).toEqual([...COMPUTER_SKILL_FOLDERS]);
        expect(source).toContain(`const MAX_PICKED: usize = ${String(MAX_COMPUTER_SKILLS_PER_READ)};`);
        expect(MIN_COMPUTER_SKILLS_PROTOCOL).toBeLessThanOrEqual(Number(REPORTED.exec(rust("envelope.rs"))?.[1]));
        expect(isComputerSkillsCapable({ hostProtocol: MIN_COMPUTER_SKILLS_PROTOCOL })).toBe(true);
        expect(isComputerSkillsCapable({ hostProtocol: MIN_COMPUTER_SKILLS_PROTOCOL - 1 })).toBe(false);
        expect(isComputerSkillsCapable({})).toBe(false);
        expect(isComputerSkillsCapable({ hostProtocol: MIN_COMPUTER_SKILLS_PROTOCOL, transport: "ssh" })).toBe(false);
    });
});

describe("a handoff of a chat's work", () => {
    it("goes only from and to the desktop app itself that reported the protocol which knows it, above the sign-in release", () => {
        const reported = Number(REPORTED.exec(readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8"))?.[1]);

        expect(MIN_HANDOFF_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_HANDOFF_PROTOCOL).toBeGreaterThan(MIN_AUTH_PROTOCOL);
        expect(isHandoffCapable({ hostProtocol: MIN_HANDOFF_PROTOCOL })).toBe(true);
        expect(isHandoffCapable({ hostProtocol: MIN_HANDOFF_PROTOCOL - 1 })).toBe(false);
        expect(isHandoffCapable({})).toBe(false);
        expect(isHandoffCapable({ hostProtocol: MIN_HANDOFF_PROTOCOL, viaDeviceId: "d" as never })).toBe(false);
        expect(isHandoffCapable({ hostProtocol: MIN_HANDOFF_PROTOCOL, transport: "headless" })).toBe(false);
    });
});

describe("the branch a new worktree starts from", () => {
    it("is named only to the desktop app itself that reported the protocol which knows the key", () => {
        const reported = Number(REPORTED.exec(readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8"))?.[1]);

        expect(MIN_START_BRANCH_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(isStartBranchCapable({ hostProtocol: MIN_START_BRANCH_PROTOCOL })).toBe(true);
        expect(isStartBranchCapable({ hostProtocol: MIN_START_BRANCH_PROTOCOL - 1 })).toBe(false);
        expect(isStartBranchCapable({})).toBe(false);
        expect(isStartBranchCapable({ hostProtocol: MIN_START_BRANCH_PROTOCOL, transport: "ssh" })).toBe(false);
    });
});

describe("words added to a running turn", () => {
    it("go only to the desktop app itself that reported the protocol which knows the key", () => {
        const reported = Number(REPORTED.exec(readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8"))?.[1]);

        expect(MIN_STEER_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(isSteerCapable({ hostProtocol: MIN_STEER_PROTOCOL })).toBe(true);
        expect(isSteerCapable({ hostProtocol: MIN_STEER_PROTOCOL - 1 })).toBe(false);
        expect(isSteerCapable({})).toBe(false);
        expect(isSteerCapable({ hostProtocol: MIN_STEER_PROTOCOL, transport: "ssh" })).toBe(false);
    });
});

describe("the report of what became of words added to a turn", () => {
    it("is asked only of the desktop app itself at the protocol that reads the key, and that is the protocol the desktop reports", () => {
        const reported = Number(REPORTED.exec(readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8"))?.[1]);

        expect(MIN_STEER_EVENT_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_STEER_EVENT_PROTOCOL).toBeGreaterThan(MIN_STEER_PROTOCOL);
        expect(isSteerReporting({ hostProtocol: MIN_STEER_EVENT_PROTOCOL })).toBe(true);
        expect(isSteerReporting({ hostProtocol: MIN_STEER_EVENT_PROTOCOL - 1 })).toBe(false);
        expect(isSteerReporting({})).toBe(false);
        expect(isSteerReporting({ hostProtocol: MIN_STEER_EVENT_PROTOCOL, transport: "ssh" })).toBe(false);
    });
});

describe("the allow of a resumed chat's request from another device", () => {
    it("is offered only for a computer whose core takes it, a server over SSH too, and that is the protocol the desktop reports", () => {
        const reported = Number(REPORTED.exec(readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/envelope.rs"), "utf8"))?.[1]);

        expect(MIN_RESUMED_ALLOW_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(MIN_RESUMED_ALLOW_PROTOCOL).toBeGreaterThan(MIN_STEER_EVENT_PROTOCOL);
        expect(isResumedAllowCapable({ hostProtocol: MIN_RESUMED_ALLOW_PROTOCOL })).toBe(true);
        expect(isResumedAllowCapable({ hostProtocol: MIN_RESUMED_ALLOW_PROTOCOL - 1 })).toBe(false);
        expect(isResumedAllowCapable({})).toBe(false);
    });
});

describe("several agents with one task", () => {
    it("are started only where each has a worktree: the desktop app itself, at the protocol the desktop reports, with the folder's switch on", () => {
        const reported = Number(REPORTED.exec(rust("envelope.rs"))?.[1]);
        const ready = { hostProtocol: MIN_WORKTREE_ONLY_PROTOCOL, worktreeFolders: ["f1"] };

        expect(MIN_WORKTREE_ONLY_PROTOCOL).toBeLessThanOrEqual(reported);
        expect(worktreeRefusalOf(ready, "f1")).toBeUndefined();
        expect(worktreeRefusalOf(ready, "f2")).toBe("worktrees_off");
        expect(worktreeRefusalOf({ ...ready, hostProtocol: MIN_WORKTREE_ONLY_PROTOCOL - 1 }, "f1")).toBe("outdated");
        expect(worktreeRefusalOf({ worktreeFolders: ["f1"] }, "f1")).toBe("outdated");
        expect(worktreeRefusalOf({ ...ready, transport: "ssh" }, "f1")).toBe("unsupported");
        expect(worktreeRefusalOf({ ...ready, transport: "headless" }, "f1")).toBe("unsupported");
    });
});

describe("a start whose agent has to ask", () => {
    it("is for the protocol the desktop reports, never for a computer that reports an older one or none", () => {
        expect(MIN_ASKING_START_PROTOCOL).toBeLessThanOrEqual(Number(REPORTED.exec(rust("envelope.rs"))?.[1]));
        expect(isAskingStartCapable({ hostProtocol: MIN_ASKING_START_PROTOCOL })).toBe(true);
        expect(isAskingStartCapable({ hostProtocol: MIN_ASKING_START_PROTOCOL - 1 })).toBe(false);
        expect(isAskingStartCapable({})).toBe(false);
    });
});

describe("a start on a chosen model", () => {
    it("is for the protocol the desktop reports, never for a computer that reports an older one or none", () => {
        expect(MIN_START_MODEL_PROTOCOL).toBeLessThanOrEqual(Number(REPORTED.exec(rust("envelope.rs"))?.[1]));
        expect(isStartModelCapable({ hostProtocol: MIN_START_MODEL_PROTOCOL })).toBe(true);
        expect(isStartModelCapable({ hostProtocol: MIN_START_MODEL_PROTOCOL - 1 })).toBe(false);
        expect(isStartModelCapable({})).toBe(false);
    });

    it("asks only a computer that keeps the run of its worktrees to give one of them up", () => {
        expect(MIN_RETIRE_PROTOCOL).toBeLessThanOrEqual(Number(REPORTED.exec(rust("envelope.rs"))?.[1]));
        expect(isRetireCapable({ hostProtocol: MIN_RETIRE_PROTOCOL })).toBe(true);
        expect(isRetireCapable({ hostProtocol: MIN_RETIRE_PROTOCOL - 1 })).toBe(false);
        expect(isRetireCapable({})).toBe(false);
        expect(isRetireCapable({ hostProtocol: MIN_RETIRE_PROTOCOL, transport: "ssh" })).toBe(false);
    });

    it("asks only the desktop app itself, at the protocol it reports, what its agents use", () => {
        expect(MIN_USAGE_PROTOCOL).toBeLessThanOrEqual(Number(REPORTED.exec(rust("envelope.rs"))?.[1]));
        expect(isUsageCapable({ hostProtocol: MIN_USAGE_PROTOCOL })).toBe(true);
        expect(isUsageCapable({ hostProtocol: MIN_USAGE_PROTOCOL - 1 })).toBe(false);
        expect(isUsageCapable({})).toBe(false);
        expect(isUsageCapable({ hostProtocol: MIN_USAGE_PROTOCOL, transport: "headless" })).toBe(false);
    });
});
