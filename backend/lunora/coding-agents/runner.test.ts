import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostDriver } from "../source-control/driver";
import { githubDriver } from "../source-control/drivers/github";
import { createGitlabDriver } from "../source-control/drivers/gitlab";
import type { HostRequest } from "../source-control/origin-fetch";
import { HostApiError } from "../source-control/origin-fetch";
import {
    AGENT_KEY_PATH,
    APPROVED_SETUP_PATH,
    AGENT_KEY_STAGE_PATH,
    buildKeyPublishCommand,
    BASE_INFO_PATH,
    CODEX_LAST_MESSAGE_PATH,
    GIT_AUTH_PATH,
    KEY_WANTED_MARK,
    PATCH_PATH,
    PR_SCRIPT_PATH,
    PROMPT_PATH,
    READ_CHUNK_BYTES,
    RUN_DIR,
    RUN_SCRIPT_PATH,
} from "./commands";
import { expandSecrets } from "./redact";
import type { CommandOutcome, RunCommandOptions, RunSpec, SandboxHandle, SandboxProvider } from "./runner";
import {
    checkPullRequest,
    describePullRequestFailure,
    finalizeRun,
    openPullRequestForBranch,
    KeyHandoverUnconfirmed,
    pollRun,
    pullRequestApiFromDriver,
    pullRequestBody,
    pullRequestProblem,
    readSetupLogTail,
    startPullRequest,
    startRun,
} from "./runner";
import { fakeKey, fakeShapedKey } from "./test-fixtures";

const PROVIDER_KEY = fakeKey("anthropic");
const GITHUB_TOKEN = fakeKey("github");
const BASIC = btoa(`x-access-token:${GITHUB_TOKEN}`);
const REMOTE = {
    cloneUrl: "https://github.com/anolilab/neore.git",
    credential: { basic: BASIC, followRedirects: true, scope: "https://github.com", token: GITHUB_TOKEN },
};
const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const ADAPTER_ERROR = /adapter/u;
const TAIL_BYTES = /tail -c (\d+)/u;
const BOUNDED_TAIL = /^tail -c \d+ /u;

interface FakeSandbox extends SandboxHandle {
    calls: { command: string; options: RunCommandOptions }[];
    detached: { command: string; envs?: Record<string, string> }[];
    files: Map<string, string>;
    killed: number;
}

const ok = (stdout = ""): CommandOutcome => {
    return { exitCode: 0, stderr: "", stdout };
};

/** A healthy sandbox; `override` answers a command first when it returns something. */
const fakeSandbox = (override?: (command: string) => CommandOutcome | undefined): FakeSandbox => {
    const sandbox: FakeSandbox = {
        calls: [],
        detached: [],
        files: new Map([
            [BASE_INFO_PATH, `${BASE_SHA}\nmain\n`],
            [CODEX_LAST_MESSAGE_PATH, "codex summary"],
        ]),
        id: "sbx-1",
        kill: vi.fn(async () => {
            sandbox.killed += 1;
        }),
        killed: 0,
        readFile: async (path) => {
            const content = sandbox.files.get(path);

            if (content === undefined) {
                throw new Error("missing");
            }

            return content;
        },
        run: async (command, options) => {
            sandbox.calls.push({ command, options });

            const answer = override?.(command);

            if (answer) {
                return answer;
            }

            if (command.startsWith("git add -A && git diff --cached --binary")) {
                return ok("diff --git a/x b/x\n+fixed\n");
            }

            if (command.startsWith("git diff --cached --stat")) {
                return ok(" x | 1 +\n");
            }

            return ok();
        },
        startDetached: async (command, options) => {
            sandbox.detached.push({ command, ...(options.envs && { envs: options.envs }) });
        },
        writeFile: async (path, content) => {
            sandbox.files.set(path, content);
        },
    };

    return sandbox;
};

const providerFor = (sandbox: FakeSandbox): SandboxProvider & { created: number } => {
    const provider = {
        connect: async () => sandbox,
        create: async () => {
            provider.created += 1;

            return sandbox;
        },
        created: 0,
    };

    return provider;
};

const spec = (overrides: Partial<RunSpec> = {}): RunSpec => {
    return {
        agent: "claude_code",
        prompt: "Fix the failing test",
        providerKey: PROVIDER_KEY,
        remote: REMOTE,
        runId: "run123",
        timeoutMs: 20 * 60 * 1000,
        ...overrides,
    };
};

const notCancelled = async () => {
    return { cancelled: false };
};

/** A stubbed `fetch` is removed after every test, so one test's host cannot answer the next one's. */
afterEach(() => {
    vi.unstubAllGlobals();
});

/** A poll answer: status line, key-wanted line, then the log bytes. */
/** A run poll's answer: status line, key-wanted line, the approval request line, then the log bytes. */
const runPollOutput = (status: string, log: string, keyWanted = false, approval = ""): CommandOutcome =>
    ok(`${status}\n${keyWanted ? KEY_WANTED_MARK : ""}\n${approval}\n${log}`);

const pollOutput = (status: string, log: string, keyWanted = false): CommandOutcome => ok(`${status}\n${keyWanted ? KEY_WANTED_MARK : ""}\n${log}`);

describe("startRun (the async hand-off)", () => {
    it("launches the run script detached and returns without waiting for the agent", async () => {
        const sandbox = fakeSandbox();
        const onSandbox = vi.fn(notCancelled);
        const result = await startRun(spec(), { onSandbox, sandboxes: providerFor(sandbox) });

        expect(result).toEqual({ sandboxId: "sbx-1", status: "started" });
        expect(onSandbox).toHaveBeenCalledWith("sbx-1");
        expect(sandbox.detached).toHaveLength(1);
        expect(sandbox.detached[0]?.command).toContain(RUN_SCRIPT_PATH);
        // Only the private run directory is made in the foreground: the agent, clone and install are the script's.
        expect(sandbox.calls.map((call) => call.command)).toEqual([`mkdir -p -m 700 ${RUN_DIR}`]);
        expect(sandbox.killed).toBe(0);
    });

    it("hands the script the setup scripts approved for this repository, and only well-formed ones", async () => {
        const sandbox = fakeSandbox();
        const approved = "c".repeat(40);

        await startRun(spec({ approvedSetupShas: [approved, "not-a-sha", `${approved}\nd`.slice(0, 41)] }), {
            onSandbox: notCancelled,
            sandboxes: providerFor(sandbox),
        });

        expect(sandbox.files.get(APPROVED_SETUP_PATH)).toBe(`${approved}\n`);

        const none = fakeSandbox();

        await startRun(spec(), { onSandbox: notCancelled, sandboxes: providerFor(none) });

        expect(none.files.get(APPROVED_SETUP_PATH)).toBe("");
    });

    it("gives the script no secret; the git credential goes to a file the clone deletes, the key waits for the poller", async () => {
        const sandbox = fakeSandbox();

        await startRun(spec(), { onSandbox: notCancelled, sandboxes: providerFor(sandbox) });

        expect(sandbox.detached[0]?.envs).not.toHaveProperty("ANTHROPIC_API_KEY");
        expect(JSON.stringify(sandbox.detached)).not.toContain(PROVIDER_KEY);
        expect([...sandbox.files.values()].join("\n")).not.toContain(PROVIDER_KEY);
        expect(JSON.stringify(sandbox.detached)).not.toContain(GITHUB_TOKEN);
        expect(JSON.stringify(sandbox.detached)).not.toContain(BASIC);
        expect(sandbox.files.get(GIT_AUTH_PATH)).toBe(BASIC);
        expect(sandbox.files.get(PROMPT_PATH)).toContain("Fix the failing test");
        expect(sandbox.files.get(RUN_SCRIPT_PATH)).not.toContain(GITHUB_TOKEN);
        expect(sandbox.files.get(RUN_SCRIPT_PATH)).not.toContain(PROVIDER_KEY);
    });

    it("writes no credential file for a repository reached without one", async () => {
        const sandbox = fakeSandbox();

        await startRun(spec({ remote: { cloneUrl: "https://git.example.com/octo/hello.git" } }), { onSandbox: notCancelled, sandboxes: providerFor(sandbox) });

        expect(sandbox.files.has(GIT_AUTH_PATH)).toBe(false);
    });

    it("kills the sandbox and launches nothing when the run was cancelled meanwhile", async () => {
        const sandbox = fakeSandbox();
        const result = await startRun(spec(), {
            onSandbox: async () => {
                return { cancelled: true };
            },
            sandboxes: providerFor(sandbox),
        });

        expect(result.status).toBe("cancelled");
        expect(sandbox.detached).toHaveLength(0);
        expect(sandbox.killed).toBe(1);
    });

    it("kills the sandbox and redacts the error when launching fails", async () => {
        const sandbox = fakeSandbox();

        sandbox.startDetached = async () => {
            throw new Error(`boom ${PROVIDER_KEY}`);
        };

        const result = await startRun(spec(), { onSandbox: notCancelled, sandboxes: providerFor(sandbox) });

        expect(result.status).toBe("failed");
        expect(result.error).not.toContain(PROVIDER_KEY);
        expect(sandbox.killed).toBe(1);
    });
});

describe("pollRun", () => {
    const secrets = expandSecrets([PROVIDER_KEY]);

    it("consumes whole lines only and advances the byte offset past them", async () => {
        const sandbox = fakeSandbox(() => runPollOutput("", "$ git clone x\npartial li"));
        const result = await pollRun(sandbox, { agent: "codex", offset: 100, secrets });

        expect(result).toEqual({ offset: 100 + "$ git clone x\n".length, text: "$ git clone x\n" });
        expect(sandbox.calls[0]?.command).toContain("tail -c +101");
    });

    it("counts the offset in bytes, not characters", async () => {
        const sandbox = fakeSandbox(() => runPollOutput("", "ünïcødé ✓\n"));
        const result = await pollRun(sandbox, { agent: "codex", offset: 0, secrets });

        expect(result.offset).toBe(new TextEncoder().encode("ünïcødé ✓\n").length);
    });

    it("formats Claude's stream-json, captures the summary, and redacts the key", async () => {
        const log = [
            JSON.stringify({ subtype: "init", type: "system" }),
            JSON.stringify({ message: { content: [{ text: `my key is ${PROVIDER_KEY}`, type: "text" }] }, type: "assistant" }),
            JSON.stringify({ result: `Done. (${PROVIDER_KEY})`, subtype: "success", type: "result" }),
            "",
        ].join("\n");
        const result = await pollRun(
            fakeSandbox(() => runPollOutput("", log)),
            { agent: "claude_code", offset: 0, secrets },
        );

        expect(result.text).toContain("agent started");
        expect(result.text).not.toContain(PROVIDER_KEY);
        expect(result.summary).toBe("Done. ([REDACTED])");
    });

    it("writes the key only once the script asks for it, after repository setup", async () => {
        const waiting = fakeSandbox(() => runPollOutput("", "setup done\n", true));

        await pollRun(waiting, { agent: "codex", offset: 0, providerKey: PROVIDER_KEY, secrets });

        // Staged, then published under the script's lock only while its request is live.
        expect(waiting.files.get(AGENT_KEY_STAGE_PATH)).toBe(PROVIDER_KEY);
        expect(waiting.files.has(AGENT_KEY_PATH)).toBe(false);
        expect(waiting.calls.some((call) => call.command === buildKeyPublishCommand())).toBe(true);

        const settingUp = fakeSandbox(() => runPollOutput("", "npm install\n"));

        await pollRun(settingUp, { agent: "codex", offset: 0, providerKey: PROVIDER_KEY, secrets });

        expect(settingUp.files.has(AGENT_KEY_STAGE_PATH)).toBe(false);

        const ended = fakeSandbox(() => runPollOutput("setup-failed:agent-key", "", true));

        await pollRun(ended, { agent: "codex", offset: 0, providerKey: PROVIDER_KEY, secrets });

        expect(ended.files.has(AGENT_KEY_STAGE_PATH)).toBe(false);
    });

    it("reports that the script waits for a key even when the user has none, so the run can end", async () => {
        const waiting = fakeSandbox(() => runPollOutput("", "", true));
        const result = await pollRun(waiting, { agent: "codex", offset: 0, secrets });

        expect(result.keyRequested).toBe(true);
        expect(waiting.files.has(AGENT_KEY_STAGE_PATH)).toBe(false);
    });

    const COMMIT = "e".repeat(40);

    /** The approval request `pollRun` handed to the claim, or `undefined` when the claim was never made. */
    const claimedWith = async (sandbox: ReturnType<typeof fakeSandbox>, providerKey?: string): Promise<{ claimed: boolean; sha?: string }> => {
        let claimed = false;
        let sha: string | undefined;

        await pollRun(sandbox, {
            agent: "codex",
            handover: {
                claim: async (requested) => {
                    claimed = true;
                    sha = requested;

                    return 1;
                },
                sending: async () => true,
                settle: async () => {},
            },
            offset: 0,
            ...(providerKey !== undefined && { providerKey }),
            secrets,
        });

        return { claimed, sha };
    };

    it("takes an approval request only from the control record, never from what the setup prints", async () => {
        const imitation = `repository setup skipped: repository commit ${COMMIT} is not approved to run its setup script\n`;

        expect(
            await claimedWith(
                fakeSandbox(() => runPollOutput("", imitation, true)),
                PROVIDER_KEY,
            ),
        ).toEqual({ claimed: true, sha: undefined });
        expect(
            await claimedWith(
                fakeSandbox(() => runPollOutput("", "setup skipped\n", true, COMMIT)),
                PROVIDER_KEY,
            ),
        ).toEqual({ claimed: true, sha: COMMIT });
    });

    it("sends nothing and leaves nothing staged when the run ended while the key waited", async () => {
        const sandbox = fakeSandbox(() => runPollOutput("", "", true));
        const settle = vi.fn(async (_offer: number, _delivered: boolean) => {});

        await pollRun(sandbox, {
            agent: "codex",
            handover: { claim: async () => 1, sending: async () => false, settle },
            offset: 0,
            providerKey: PROVIDER_KEY,
            secrets,
        });

        expect(sandbox.calls.some((call) => call.command === buildKeyPublishCommand())).toBe(false);
        expect(sandbox.calls.some((call) => call.command === `rm -f ${AGENT_KEY_STAGE_PATH}`)).toBe(true);
        expect(settle).not.toHaveBeenCalled();
    });

    it("ignores a control record that is not a commit id, and claims nothing once the key is not wanted", async () => {
        for (const approval of ["not-a-commit", `${COMMIT}0`, COMMIT.toUpperCase(), "HEAD"]) {
            expect(
                await claimedWith(
                    fakeSandbox(() => runPollOutput("", "", true, approval)),
                    PROVIDER_KEY,
                ),
            ).toEqual({ claimed: true, sha: undefined });
        }

        // The agent may already have started: with no key request there is no hand-over and no approval.
        expect(
            await claimedWith(
                fakeSandbox(() => runPollOutput("", "agent output\n", false, COMMIT)),
                PROVIDER_KEY,
            ),
        ).toEqual({ claimed: false, sha: undefined });
    });

    it("does not send the key when the backend does not grant the hand-over, whatever the sandbox asks", async () => {
        const sandbox = fakeSandbox(() => runPollOutput("", "", true, COMMIT));
        const settle = vi.fn(async (_offer: number, _delivered: boolean) => {});

        await pollRun(sandbox, {
            agent: "codex",
            handover: { claim: async () => undefined, sending: async () => true, settle },
            offset: 0,
            providerKey: PROVIDER_KEY,
            secrets,
        });

        expect(sandbox.files.has(AGENT_KEY_STAGE_PATH)).toBe(false);
        expect(sandbox.calls.some((call) => call.command === buildKeyPublishCommand())).toBe(false);
        expect(settle).not.toHaveBeenCalled();
    });

    it("settles a hand-over by what happened: delivered, refused, or failed to run", async () => {
        const settle = vi.fn(async (_offer: number, _delivered: boolean) => {});
        const handover = { claim: async () => 1, sending: async () => true, settle };
        const poll = async (publish: () => CommandOutcome): Promise<void> => {
            await pollRun(
                fakeSandbox((command) => (command === buildKeyPublishCommand() ? publish() : runPollOutput("", "", true, COMMIT))),
                { agent: "codex", handover, offset: 0, providerKey: PROVIDER_KEY, secrets },
            );
        };

        await poll(() => ok());
        await poll(() => {
            return { exitCode: 3, stderr: "", stdout: "" };
        });
        await expect(
            poll(() => {
                throw new Error("response lost");
            }),
        ).rejects.toBeInstanceOf(KeyHandoverUnconfirmed);

        // Delivered; refused (offer again later); and no settlement for a publish that threw: it may have delivered, so the
        // run is told the hand-over cannot be confirmed and the key is not offered again.
        expect(settle.mock.calls).toEqual([
            [1, true],
            [1, false],
        ]);
    });

    it("settles an offer that never reached the sandbox as not delivered, keeps the original error if settling fails too, and does not settle a publish that may have run", async () => {
        const settle = vi.fn(async (_offer: number, _delivered: boolean) => {
            throw new Error("backend unreachable");
        });
        const handover = { claim: async () => 1, sending: async () => true, settle };
        const stagingFails = fakeSandbox(() => runPollOutput("", "", true, COMMIT));

        stagingFails.writeFile = async () => {
            throw new Error("disk full");
        };

        // Before the publish runs: the offer is settled, and the staging error is the one reported.
        await expect(pollRun(stagingFails, { agent: "codex", handover, offset: 0, providerKey: PROVIDER_KEY, secrets })).rejects.toThrow("disk full");

        const publishFails = fakeSandbox((command) => {
            if (command === buildKeyPublishCommand()) {
                throw new Error("response lost");
            }

            return runPollOutput("", "", true, COMMIT);
        });

        await expect(pollRun(publishFails, { agent: "codex", handover, offset: 0, providerKey: PROVIDER_KEY, secrets })).rejects.toBeInstanceOf(
            KeyHandoverUnconfirmed,
        );
        // Only the staging failure, which happened before anything was sent, settled the offer.
        expect(settle.mock.calls).toEqual([[1, false]]);
    });

    it("removes the staged key when the hand-over cannot run, so a late write does not outlive its request", async () => {
        const sandbox = fakeSandbox((command) => {
            if (command === buildKeyPublishCommand()) {
                throw new Error("sandbox unreachable");
            }

            return command.startsWith("rm -f") ? { exitCode: 0, stderr: "", stdout: "" } : runPollOutput("", "", true);
        });

        await expect(pollRun(sandbox, { agent: "codex", offset: 0, providerKey: PROVIDER_KEY, secrets })).rejects.toThrow("sandbox unreachable");

        expect(sandbox.calls.some((call) => call.command === `rm -f ${AGENT_KEY_STAGE_PATH}`)).toBe(true);
    });

    it("says when the key hand-over failed, without the key, and tries again next poll", async () => {
        const sandbox = fakeSandbox((command) =>
            command === buildKeyPublishCommand() ? { exitCode: 1, stderr: PROVIDER_KEY, stdout: "" } : runPollOutput("", "setup done\n", true),
        );
        const result = await pollRun(sandbox, { agent: "codex", offset: 0, providerKey: PROVIDER_KEY, secrets });

        expect(result.text).toContain("agent key hand-over failed (exit 1)");
        expect(result.text).not.toContain(PROVIDER_KEY);
    });

    it("reports the status and takes the unterminated tail once the script ended", async () => {
        const result = await pollRun(
            fakeSandbox(() => runPollOutput("agent:0", "last words")),
            { agent: "codex", offset: 0, secrets },
        );

        expect(result.status).toEqual({ exitCode: 0, kind: "agent" });
        expect(result.text).toBe("last words");
    });
});

describe("readSetupLogTail", () => {
    const secrets = expandSecrets([PROVIDER_KEY]);
    // Setup output longer than two poll chunks, with the failure and a key at its very end.
    const log = `${"setup output line\n".repeat(Math.ceil((READ_CHUNK_BYTES * 2) / "setup output line\n".length))}npm ERR! missing script ${PROVIDER_KEY}\n`;
    // What `tail -c N` prints: the last N bytes of the log.
    const tailOf = (command: string): CommandOutcome => {
        const bytes = Number(TAIL_BYTES.exec(command)?.[1]);

        return ok(log.slice(-bytes));
    };

    it("a poll alone stops short of a failure at the end of a long log", async () => {
        // The poll reads one chunk from its offset, so the failure lies past what it returns.
        const first = await pollRun(
            fakeSandbox(() => runPollOutput("setup-failed:repo-setup", log.slice(0, READ_CHUNK_BYTES))),
            {
                agent: "claude_code",
                offset: 0,
                secrets,
            },
        );

        expect(first.text).not.toContain("npm ERR!");
    });

    it("reads the end of the sandbox's own log, redacted", async () => {
        const tail = await readSetupLogTail(fakeSandbox(tailOf), secrets);

        expect(tail).toContain("npm ERR! missing script [REDACTED]\n");
        expect(tail).not.toContain(PROVIDER_KEY);
    });

    it("redacts a key the run was not given, by its shape, when the stored key changed mid-run", async () => {
        // `secrets` holds only the key now stored; the setup script printed the key the run started with.
        const oldKey = fakeShapedKey("anthropic-shaped");
        const tail = await readSetupLogTail(
            fakeSandbox(() => ok(`npm ERR! using key ${oldKey}\n`)),
            secrets,
        );

        expect(tail).toBe("npm ERR! using key [REDACTED]\n");
    });

    it("rejects a tail that exits nonzero, so the caller keeps the poll's log instead of an empty one", async () => {
        const failed = (): CommandOutcome => {
            return { exitCode: 1, stderr: "", stdout: "" };
        };

        await expect(readSetupLogTail(fakeSandbox(failed), secrets)).rejects.toThrow("exited with 1");
    });

    it("asks the sandbox for a bounded tail, not the whole log", async () => {
        const sandbox = fakeSandbox(tailOf);

        await readSetupLogTail(sandbox, secrets);

        expect(sandbox.calls[0]?.command).toMatch(BOUNDED_TAIL);
    });
});

describe("finalizeRun", () => {
    const secrets = expandSecrets([PROVIDER_KEY]);
    const base = { secrets, timeoutMs: 20 * 60 * 1000 };

    it("collects diff, stat and summary on success, and kills the sandbox", async () => {
        const sandbox = fakeSandbox();
        const outcome = await finalizeRun(sandbox, { ...base, agent: "claude_code", status: { exitCode: 0, kind: "agent" }, summary: "Fixed it" });

        expect(outcome).toMatchObject({ baseBranch: "main", baseSha: BASE_SHA, diffStat: "x | 1 +", status: "succeeded", summary: "Fixed it" });
        expect(outcome.diff).toContain("+fixed");
        expect(sandbox.killed).toBe(1);
    });

    it("reads codex's summary from its last-message file", async () => {
        const outcome = await finalizeRun(fakeSandbox(), { ...base, agent: "codex", status: { exitCode: 0, kind: "agent" } });

        expect(outcome.summary).toBe("codex summary");
    });

    it.each([
        ["a setup failure", { kind: "setup-failed", step: "clone" } as const, "Setup failed while cloning the repository"],
        ["a repository setup failure", { kind: "setup-failed", step: "repo-setup" } as const, "after its setup script (.neore/setup)"],
        ["an unknown setup step", { kind: "setup-failed", step: "other" } as const, 'Setup failed at step "other"'],
        // The status text is the agent's to write: a name every object inherits is not a step.
        ["a step named like an inherited property", { kind: "setup-failed", step: "constructor" } as const, 'Setup failed at step "constructor"'],
        ["a step named __proto__", { kind: "setup-failed", step: "__proto__" } as const, 'Setup failed at step "__proto__"'],
        ["a timeout", { exitCode: 124, kind: "agent" } as const, "Timed out after 20 minutes"],
        ["a non-zero exit", { exitCode: 2, kind: "agent" } as const, "exited with code 2"],
    ])("fails on %s and still kills the sandbox", async (_label, status, error) => {
        const sandbox = fakeSandbox();
        const outcome = await finalizeRun(sandbox, { ...base, agent: "claude_code", status });

        expect(outcome.status).toBe("failed");
        expect(outcome.error).toContain(error);
        expect(outcome.diff).toBeUndefined();
        expect(sandbox.killed).toBe(1);
    });

    it("kills the sandbox when reading the diff throws", async () => {
        const sandbox = fakeSandbox((command) => {
            if (command.startsWith("git add")) {
                throw new Error("connection reset");
            }

            return undefined;
        });
        const outcome = await finalizeRun(sandbox, { ...base, agent: "claude_code", status: { exitCode: 0, kind: "agent" } });

        expect(outcome).toMatchObject({ error: "connection reset", status: "failed" });
        expect(sandbox.killed).toBe(1);
    });

    it("redacts the key from the summary", async () => {
        const outcome = await finalizeRun(fakeSandbox(), {
            ...base,
            agent: "claude_code",
            status: { exitCode: 0, kind: "agent" },
            summary: `key ${PROVIDER_KEY}`,
        });

        expect(outcome.summary).toBe("key [REDACTED]");
    });
});

const prSpec = (overrides: Record<string, unknown> = {}) => {
    return {
        baseBranch: "main",
        diff: "diff --git a/x b/x\n",
        remote: REMOTE,
        runId: "run123",
        title: "Coding agent: fix",
        ...overrides,
    };
};

describe("pull requests (async: start, poll, then the API)", () => {
    const secrets = expandSecrets([GITHUB_TOKEN, BASIC]);

    it("starts the PR script detached in a FRESH sandbox and returns without running git", async () => {
        const sandbox = fakeSandbox();
        const provider = providerFor(sandbox);
        const pullRequest = prSpec();
        const result = await startPullRequest(pullRequest as never, { sandboxes: provider });

        expect(result).toEqual({ sandboxId: "sbx-1" });
        expect(provider.created).toBe(1);
        expect(sandbox.files.get(PATCH_PATH)).toBe(pullRequest.diff);
        expect(sandbox.files.get(PR_SCRIPT_PATH)).toContain("git' 'apply'");
        expect(sandbox.detached).toHaveLength(1);
        expect(sandbox.calls).toHaveLength(0);
        expect(sandbox.killed).toBe(0);
    });

    it("keeps the token out of every environment and the script — it is a file the script reads", async () => {
        const sandbox = fakeSandbox();

        await startPullRequest(prSpec() as never, { sandboxes: providerFor(sandbox) });

        expect(sandbox.detached[0]?.envs).toBeUndefined();
        expect(sandbox.files.get(GIT_AUTH_PATH)).toBe(BASIC);
        expect(sandbox.files.get(PR_SCRIPT_PATH)).not.toContain(GITHUB_TOKEN);
        expect(sandbox.files.get(PR_SCRIPT_PATH)).not.toContain(BASIC);
    });

    it("kills the sandbox and redacts the error when starting fails", async () => {
        const sandbox = fakeSandbox();

        sandbox.startDetached = async () => {
            throw new Error(`boom ${GITHUB_TOKEN}`);
        };

        const result = await startPullRequest(prSpec() as never, { sandboxes: providerFor(sandbox) });

        expect(result.error).toContain("boom");
        expect(result.error).not.toContain(GITHUB_TOKEN);
        expect(sandbox.killed).toBe(1);
    });

    it("reports pending while the script runs, and leaves the sandbox alone", async () => {
        const sandbox = fakeSandbox(() => pollOutput("", "$ git clone ..."));
        const check = await checkPullRequest(sandbox, { runId: "run123", secrets });

        expect(check.status).toBe("pending");
        expect(sandbox.killed).toBe(0);
    });

    it("reports the pushed branch and kills the sandbox", async () => {
        const sandbox = fakeSandbox(() => pollOutput("pushed", `$ git push origin neore/agent-run123 ${GITHUB_TOKEN}`));
        const check = await checkPullRequest(sandbox, { runId: "run123", secrets });

        expect(check).toMatchObject({ branch: "neore/agent-run123", status: "pushed" });
        expect(check.log).not.toContain(GITHUB_TOKEN);
        expect(sandbox.killed).toBe(1);
    });

    it("explains a failed step and kills the sandbox", async () => {
        const sandbox = fakeSandbox(() => pollOutput("failed:apply", "error: patch failed"));
        const check = await checkPullRequest(sandbox, { runId: "run123", secrets });

        expect(check).toMatchObject({ error: "The change no longer applies to the base branch.", status: "failed" });
        expect(sandbox.killed).toBe(1);
    });

    it("opens the PR through the adapter for the pushed branch", async () => {
        const createPullRequest = vi.fn(async () => {
            return { url: "https://github.com/anolilab/neore/pull/1" };
        });
        const { url } = await openPullRequestForBranch(
            { baseBranch: "main", body: "summary", branch: "neore/agent-run123", repository: "anolilab/neore", title: "t" },
            { createPullRequest },
        );

        expect(url).toBe("https://github.com/anolilab/neore/pull/1");
        expect(createPullRequest).toHaveBeenCalledWith({
            base: "main",
            body: "summary",
            head: "neore/agent-run123",
            repository: "anolilab/neore",
            title: "t",
        });
    });
});

describe("a pull request that may already exist", () => {
    const input = { baseBranch: "main", body: "b", branch: "neore/agent-run123", repository: "anolilab/neore", title: "t" };

    it("records the open pull request for the branch instead of creating another", async () => {
        const createPullRequest = vi.fn(async () => {
            return { url: "https://github.com/anolilab/neore/pull/2" };
        });
        const findOpenPullRequest = vi.fn(async () => {
            return { url: "https://github.com/anolilab/neore/pull/1" };
        });

        await expect(openPullRequestForBranch(input, { createPullRequest, findOpenPullRequest })).resolves.toEqual({
            url: "https://github.com/anolilab/neore/pull/1",
        });
        expect(findOpenPullRequest).toHaveBeenCalledWith({ head: "neore/agent-run123", repository: "anolilab/neore" });
        expect(createPullRequest).not.toHaveBeenCalled();
    });

    it("creates when there is none, or the lookup fails", async () => {
        const createPullRequest = vi.fn(async () => {
            return { url: "https://github.com/anolilab/neore/pull/2" };
        });

        await openPullRequestForBranch(input, { createPullRequest, findOpenPullRequest: async () => undefined });
        await openPullRequestForBranch(input, {
            createPullRequest,
            findOpenPullRequest: async () => {
                throw new Error("down");
            },
        });

        expect(createPullRequest).toHaveBeenCalledTimes(2);
    });

    it("puts the host's reason in the log, redacted, and says an unreadable answer may have opened one", () => {
        const refused = new HostApiError("Host API error: 422", 422, false, { detail: "A pull request already exists for o:b token-abc" });
        const lost = new HostApiError("The host's answer could not be read", 0, false, { unconfirmed: true });
        const secrets = expandSecrets(["token-abc"]);

        const text = describePullRequestFailure(refused, secrets);

        expect(text).toContain("A pull request already exists");
        expect(text).not.toContain("token-abc");
        expect(describePullRequestFailure(lost, secrets)).toContain("may have opened it anyway");
        expect(describePullRequestFailure(new Error("boom"), secrets)).toBe("Could not open the pull request: boom");
    });
});

describe(pullRequestBody, () => {
    it("cuts the agent's summary to what the host takes, and keeps the note under it", () => {
        const summary = "x".repeat(20_000);
        const cut = pullRequestBody(summary, 4000);

        expect(cut).toHaveLength(4000);
        expect(cut).toContain("Review the change before merging.");
        expect(pullRequestBody(summary)).toContain(summary);
    });
});

describe("pullRequestProblem", () => {
    const server = createGitlabDriver({ basePath: "/gitlab", origin: "https://example.com" });
    const host = { driver: githubDriver, remote: REMOTE };

    it("finds none on any host with a sign-in, a base branch and a complete diff", () => {
        expect(pullRequestProblem({ baseBranch: "main", host })).toBeUndefined();
        expect(pullRequestProblem({ baseBranch: "main", host: { ...host, driver: server } })).toBeUndefined();
    });

    it.each([
        ["the host is not one a person connects", { host: { remote: { cloneUrl: "x" } } }, "cannot be opened on this repository's host"],
        ["GitHub is not connected", { host: { ...host, problem: "not_connected" as const } }, "connect GitHub in Settings"],
        [
            "the server is not connected",
            { host: { driver: server, problem: "not_connected" as const, remote: { cloneUrl: "x" } } },
            "connect example.com/gitlab in Settings",
        ],
        ["the token has ended", { host: { ...host, driver: server, problem: "expired" as const } }, "connect it again"],
        ["the base branch is unknown", { baseBranch: "HEAD" }, "base branch"],
        ["the diff was cut", { diffTruncated: true }, "too large"],
    ])("says why when %s", (_label, input, reason) => {
        expect(pullRequestProblem({ baseBranch: "main", host, ...input })).toContain(reason);
    });
});

describe("the pull request goes through the host adapter", () => {
    it("sends the token only to the driver's API origin, with the driver's headers", async () => {
        let seen: { method?: string; requestHeaders?: Record<string, string>; url?: string } | undefined;
        const driver = {
            apiOrigin: "https://api.example.com",
            authorization: (token: string) => `Basic ${token}`,
            createPullRequest: async (request: HostRequest, input: unknown) => {
                const response = await request("/new-pull-request", { json: input, method: "POST" });
                const data = (await response.json()) as { url?: string };

                return { url: data.url ?? "" };
            },
            headers: { "X-Driver": "1" },
        };

        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
                const headers = new Headers(init?.headers);

                seen = {
                    method: init?.method,
                    requestHeaders: { Authorization: headers.get("authorization") ?? "", "X-Driver": headers.get("x-driver") ?? "" },
                    url: String(input),
                };

                return Response.json({ url: "https://api.example.com/pull/5" });
            }),
        );

        const api = pullRequestApiFromDriver(driver as unknown as Pick<HostDriver, "apiOrigin" | "createPullRequest" | "headers">, GITHUB_TOKEN);
        const { url } = await api.createPullRequest({ base: "main", body: "b", head: "h", repository: "octo/hello", title: "t" });

        expect(url).toBe("https://api.example.com/pull/5");
        expect(seen?.url).toBe("https://api.example.com/new-pull-request");
        expect(seen?.method).toBe("POST");
        expect(seen?.requestHeaders?.Authorization).toBe(`Basic ${GITHUB_TOKEN}`);
        expect(seen?.requestHeaders?.["X-Driver"]).toBe("1");
    });

    it("refuses to build an adapter API for a driver that cannot open one", async () => {
        expect(() =>
            pullRequestApiFromDriver(
                { apiOrigin: "https://api.example.com", headers: {} } as unknown as Pick<HostDriver, "apiOrigin" | "createPullRequest" | "headers">,
                GITHUB_TOKEN,
            ),
        ).toThrow(ADAPTER_ERROR);
    });

    it("the actions file talks to the adapter, never to GitHub's API on its own", async () => {
        const source = await readFile(decodeURIComponent(new URL("execute.ts", import.meta.url).pathname), "utf8");

        expect(source).not.toContain("api.github.com");
        expect(source).not.toContain("githubPullRequestCreator");
        expect(source).toContain("pullRequestApiFromDriver");
    });

    it("links a pull request opened from the button to its thread, and logs a link that fails", async () => {
        const source = await readFile(decodeURIComponent(new URL("execute.ts", import.meta.url).pathname), "utf8");

        expect(source).toContain("linkOpenedPullRequest(ctx, run)");
        expect(source).toContain("else if (prUrl !== undefined)");
        expect(source).toContain("recordOpenedPullRequestWithRetry(ctx");

        const retrySource = await readFile(decodeURIComponent(new URL("../source-control/pr-link-retry.ts", import.meta.url).pathname), "utf8");

        expect(retrySource).toContain("could not link the opened pull request");
    });
});
