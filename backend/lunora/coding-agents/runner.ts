/**
 * One coding-agent run against an abstract sandbox, as three short steps.
 *
 * A run takes up to 20 minutes, and nothing on our side may hold on for that
 * long: a scheduled action is dispatched from the SchedulerDO's alarm, which
 * Cloudflare caps at 15 minutes of wall time
 * (https://developers.cloudflare.com/workers/platform/limits/), and the chat
 * agent loop must not block on it. So the work happens INSIDE the sandbox, in a
 * detached script (`buildRunScript`), and the backend only:
 *
 * 1. {@link startRun} — creates the sandbox, writes the script, the prompt and
 *    the git credential, and launches the script in the background;
 * 2. {@link pollRun} — reads the log from a byte offset, formats and redacts
 *    it, hands over the provider key once the script asks for it (after the
 *    repository's own setup script ended), and reports whether it finished;
 * 3. {@link finalizeRun} — collects the diff and summary and kills the sandbox.
 *
 * Each step takes seconds. Kept free of Lunora and E2B so the lifecycle is
 * testable against a fake sandbox: `sandbox-provider.ts` supplies the real one,
 * `execute.ts` the persistence and scheduling. Every byte that leaves the
 * sandbox goes through `redactSecrets`, and every step that ends the run kills
 * the sandbox on every exit path.
 */
import { formatClaudeStreamLine } from "./agent-output";
import type { CodingAgentId, CommitAuthor, GitRemote, RunStatus } from "./commands";
import {
    AGENT_KEY_STAGE_PATH,
    APPROVED_SETUP_PATH,
    agentEnv,
    BASE_INFO_PATH,
    buildAgentPrompt,
    buildDiffCommand,
    buildDiffStatCommand,
    buildKeyPublishCommand,
    buildPollCommand,
    buildPullRequestScript,
    buildRunScript,
    CODEX_LAST_MESSAGE_PATH,
    DIFF_MAX_BYTES,
    GIT_AUTH_PATH,
    isSetupSha,
    KEY_WANTED_MARK,
    parsePullRequestStatus,
    parseRunStatus,
    PATCH_PATH,
    PR_LOG_PATH,
    PR_SCRIPT_PATH,
    PR_STATUS_COMMAND,
    prBranchName,
    PROMPT_PATH,
    READ_CHUNK_BYTES,
    REPO_DIR,
    RUN_LOG_PATH,
    RUN_DIR,
    RUN_SCRIPT_PATH,
    secretsOf,
    SETUP_STEP_LABELS,
    TIMEOUT_EXIT_CODE,
} from "./commands";
import { expandSecrets, redactSecrets } from "./redact";
import { completeTailLines } from "./setup-fix";
import type { RepoHost } from "./repo-host";
import { isHostCapabilityAvailable } from "../source-control/capabilities";
import type { HostDriver } from "../source-control/driver";
import { hostNameOf } from "../source-control/host-drivers";
import { createBoundRequester, HostApiError } from "../source-control/origin-fetch";

export interface CommandOutcome {
    exitCode: number;
    stderr: string;
    stdout: string;
}

export interface RunCommandOptions {
    cwd?: string;
    envs?: Record<string, string>;
    timeoutMs: number;
}

/** The slice of a sandbox a run needs. A non-zero exit resolves; only transport failures reject. */
export interface SandboxHandle {
    readonly id: string;
    kill: () => Promise<void>;
    readFile: (path: string) => Promise<string>;
    run: (command: string, options: RunCommandOptions) => Promise<CommandOutcome>;
    /** Start a command that keeps running after this call returns — and after the calling action ends. */
    startDetached: (command: string, options: { cwd?: string; envs?: Record<string, string> }) => Promise<void>;
    writeFile: (path: string, content: string) => Promise<void>;
}

export interface SandboxProvider {
    /** Reattach to a running sandbox; rejects when it is gone (killed or timed out). */
    connect: (sandboxId: string) => Promise<SandboxHandle>;
    create: (options: { metadata: Record<string, string>; timeoutMs: number }) => Promise<SandboxHandle>;
}

export interface RunSpec {
    agent: CodingAgentId;
    /** Checkout commit ids the user approved to run the repository's `.neore/setup` for; setup runs only for one of them. */
    approvedSetupShas?: ReadonlyArray<string>;
    branch?: string;
    prompt: string;
    providerKey: string;
    remote: GitRemote;
    runId: string;
    /** A fix run for a failed repository setup step: the script leaves that step out so the agent can repair it. */
    skipRepoSetup?: boolean;
    /** Wall-clock budget for the whole run; also the sandbox's own lifetime. */
    timeoutMs: number;
}

export interface RunOutcome {
    baseBranch?: string;
    baseSha?: string;
    diff?: string;
    diffStat?: string;
    diffTruncated?: boolean;
    error?: string;
    exitCode?: number;
    status: "cancelled" | "failed" | "succeeded";
    summary?: string;
}

const COMMAND_TIMEOUT_MS = 60 * 1000;

/** Left for the script to wrap up and be polled after the agent's own budget. */
const WRAP_UP_MS = 2 * 60 * 1000;

const describeFailure = (step: string, outcome: CommandOutcome): string => {
    const detail = (outcome.stderr || outcome.stdout).trim().split("\n").slice(-5).join("\n");

    return `${step} failed (exit ${String(outcome.exitCode)})${detail ? `: ${detail}` : ""}`;
};

const setupFailure = (step: string): string => {
    // Own properties only: the status text is the agent's to write, and "constructor" is not a step.
    const label = Object.hasOwn(SETUP_STEP_LABELS, step) ? SETUP_STEP_LABELS[step] : undefined;

    return `${label ? `Setup failed while ${label}` : `Setup failed at step "${step}"`}. See the log for details.`;
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface StartResult {
    error?: string;
    sandboxId?: string;
    status: "cancelled" | "failed" | "started";
}

/**
 * Create the sandbox and launch the run script. The sandbox id is persisted
 * (`onSandbox`) BEFORE anything is launched, so a cancel or an account deletion
 * racing this step can still find and kill it.
 */
export const startRun = async (
    spec: RunSpec,
    dependencies: { onSandbox: (sandboxId: string) => Promise<{ cancelled: boolean }>; sandboxes: SandboxProvider },
): Promise<StartResult> => {
    const secrets = expandSecrets([spec.providerKey, ...secretsOf(spec.remote)]);
    let sandbox: SandboxHandle | undefined;

    try {
        sandbox = await dependencies.sandboxes.create({ metadata: { purpose: "coding-agent", runId: spec.runId }, timeoutMs: spec.timeoutMs });

        const registered = await dependencies.onSandbox(sandbox.id);

        if (registered.cancelled) {
            await sandbox.kill().catch(() => {});

            return { sandboxId: sandbox.id, status: "cancelled" };
        }

        const script = buildRunScript({
            agent: spec.agent,
            ...(spec.branch !== undefined && { branch: spec.branch }),
            remote: spec.remote,
            skipRepoSetup: spec.skipRepoSetup === true,
            timeoutSeconds: (spec.timeoutMs - WRAP_UP_MS) / 1000,
        });

        await sandbox.writeFile(RUN_SCRIPT_PATH, script);
        await sandbox.writeFile(PROMPT_PATH, buildAgentPrompt(spec.prompt));

        if (spec.remote.credential !== undefined) {
            await sandbox.writeFile(GIT_AUTH_PATH, spec.remote.credential.basic);
        }

        // No secret in the script's environment: the repository's setup script runs
        // before the agent, and the provider key is handed over by `pollRun` after it.
        // The private directory is what tells the poller this run uses the current protocol.
        const prepared = await sandbox.run(`mkdir -p -m 700 ${RUN_DIR}`, { cwd: "/home/user", timeoutMs: COMMAND_TIMEOUT_MS });

        if (prepared.exitCode !== 0) {
            throw new Error("Could not create the run directory in the sandbox.");
        }

        const approved = (spec.approvedSetupShas ?? []).filter((sha) => isSetupSha(sha));

        await sandbox.writeFile(APPROVED_SETUP_PATH, approved.map((sha) => `${sha}\n`).join(""));
        await sandbox.startDetached(`bash ${RUN_SCRIPT_PATH} > ${RUN_LOG_PATH} 2>&1 < /dev/null`, {
            cwd: "/home/user",
            envs: agentEnv(spec.agent),
        });

        return { sandboxId: sandbox.id, status: "started" };
    } catch (error) {
        await sandbox?.kill().catch(() => {});

        return { error: redactSecrets(errorText(error), secrets).slice(0, 2000), ...(sandbox && { sandboxId: sandbox.id }), status: "failed" };
    }
};

export interface PollResult {
    /** The script is waiting for the provider key. */
    keyRequested?: boolean;
    /** Byte offset to resume from next time. */
    offset: number;
    /** Set once the script has written its status. */
    status?: RunStatus;
    /** Claude's final `result` text, when this chunk carried it. */
    summary?: string;
    /** Formatted, redacted log text to append. */
    text: string;
}

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

const formatClaudeChunk = (chunk: string): { summary?: string; text: string } => {
    let summary: string | undefined;
    const lines: string[] = [];

    for (const line of chunk.split("\n")) {
        if (!line) {
            continue;
        }

        const formatted = formatClaudeStreamLine(line);

        if (formatted.summary !== undefined) {
            summary = formatted.summary;
        }

        if (formatted.text) {
            lines.push(formatted.text);
        }
    }

    return { ...(summary !== undefined && { summary }), text: lines.length > 0 ? `${lines.join("\n")}\n` : "" };
};

/**
 * The backend's side of the key hand-over, kept outside the sandbox. `claim` is asked once per offer, before the key
 * leaves, with the approval request the poll read; it answers whether this poll may deliver the key, and it records that
 * decision (and the approval request, first time only) before anything is sent. `settle` says how the offer ended.
 */
export interface KeyHandover {
    claim: (setupApprovalSha: string | undefined) => Promise<number | undefined>;
    /** Recorded just before the publish runs: from then on the key may have been delivered. False: the run ended meanwhile. */
    sending: (offer: number) => Promise<boolean>;
    settle: (offer: number, delivered: boolean) => Promise<void>;
}

/** The publish of the provider key threw, so whether the agent got it is unknown; the key is not offered again. */
export class KeyHandoverUnconfirmed extends Error {
    constructor(cause: unknown) {
        super("The key hand-over could not be confirmed", { cause });
        this.name = "KeyHandoverUnconfirmed";
    }
}

/**
 * Stages the key and publishes it, and tells `handover` how it ended. A staged key outlives its request only if both steps
 * fail, so a failure of either removes it again, best effort, before the error goes on. A failure before the publish ran
 * settles the offer as not delivered, so it can be made again; a publish that threw may have delivered, and ends in
 * {@link KeyHandoverUnconfirmed}; one that answered settles by its exit code. Returns what the person should see for a hand-over that did not complete.
 */
const deliverKey = async (
    sandbox: Pick<SandboxHandle, "run" | "writeFile">,
    key: string,
    handover: KeyHandover | undefined,
    offer: number,
): Promise<string> => {
    const removeStaged = async (): Promise<void> => {
        await sandbox.run(`rm -f ${AGENT_KEY_STAGE_PATH}`, { cwd: "/home/user", timeoutMs: COMMAND_TIMEOUT_MS }).catch(() => {});
    };

    try {
        await sandbox.writeFile(AGENT_KEY_STAGE_PATH, key);
    } catch (error) {
        await removeStaged();
        await handover?.settle(offer, false).catch(() => {});

        throw error;
    }

    let published: CommandOutcome;
    let sent = false;

    try {
        if (handover && !(await handover.sending(offer))) {
            // The run was cancelled or ended while the key waited: nothing is sent, nothing stays staged.
            await removeStaged();

            return "";
        }

        sent = true;
        published = await sandbox.run(buildKeyPublishCommand(), { cwd: "/home/user", timeoutMs: COMMAND_TIMEOUT_MS });
    } catch (error) {
        await removeStaged();

        if (!sent || handover === undefined) {
            // Nothing was sent: the offer is settled as not delivered, and the next poll may make it again.
            await handover?.settle(offer, false).catch(() => {});

            throw error;
        }

        // The publish may have run and delivered the key before its answer was lost: it is never offered again, and the run
        // says so instead of waiting on a hand-over that cannot be confirmed.
        throw new KeyHandoverUnconfirmed(error);
    }

    await handover?.settle(offer, published.exitCode === 0);

    return published.exitCode === 0 ? "" : `agent key hand-over failed (exit ${String(published.exitCode)}); trying again\n`;
};

/** The first line of `text`, and what follows it. */
const splitLine = (text: string): [string, string] => {
    const newline = text.indexOf("\n");

    return newline === -1 ? [text, ""] : [text.slice(0, newline), text.slice(newline + 1)];
};

/**
 * Read what the script logged since `offset`. Only whole lines are consumed —
 * the rest is re-read next poll — so neither a secret nor a JSON event is ever
 * split across two polls. The exceptions: a line longer than a whole read, and
 * the tail once the script has ended.
 *
 * When the script waits for the provider key (repository setup has ended), the
 * key is written to its private directory. Without a key the script gives up on
 * its own (`setup-failed:agent-key`).
 */
export const pollRun = async (
    sandbox: Pick<SandboxHandle, "run" | "writeFile">,
    input: { agent: CodingAgentId; handover?: KeyHandover; offset: number; providerKey?: string; secrets: ReadonlyArray<string> },
): Promise<PollResult> => {
    const result = await sandbox.run(buildPollCommand(input.offset), { cwd: "/home/user", timeoutMs: COMMAND_TIMEOUT_MS });
    const [statusLine, afterStatus] = splitLine(result.stdout);
    const [keyLine, afterKey] = splitLine(afterStatus);
    const [approvalLine, chunk] = splitLine(afterKey);
    const status = parseRunStatus(statusLine);
    let keyFailure = "";

    const keyRequested = !status && keyLine.trim() === KEY_WANTED_MARK;
    // The script's own record of why it skipped setup, valid only as a commit id, and only while it still waits for the key.
    const setupApprovalSha = keyRequested && isSetupSha(approvalLine.trim()) ? approvalLine.trim() : undefined;

    // The request is the sandbox's word, which the agent can repeat once it runs: the backend's own record decides whether
    // the key may go, and the first answer closes both that and the approval prompt for good.
    let offer: number | undefined;

    if (keyRequested && input.providerKey) {
        offer = input.handover ? await input.handover.claim(setupApprovalSha) : 0;
    }

    if (input.providerKey && offer !== undefined) {
        keyFailure = await deliverKey(sandbox, input.providerKey, input.handover, offer);
    }

    const lastNewline = chunk.lastIndexOf("\n");
    let consumed = chunk;

    if (!status && lastNewline !== -1) {
        consumed = chunk.slice(0, lastNewline + 1);
    } else if (!status && utf8Length(chunk) < READ_CHUNK_BYTES) {
        consumed = "";
    }

    const redacted = redactSecrets(consumed, input.secrets);
    const rendered = input.agent === "claude_code" ? formatClaudeChunk(redacted) : { text: redacted };

    return {
        offset: input.offset + utf8Length(consumed),
        ...(keyRequested && { keyRequested }),
        ...(status && { status }),
        ...rendered,
        text: `${rendered.text}${keyFailure}`,
    };
};

/** Bytes read from the end of the run log for "Fix setup": far more than the stored tail, so its last lines are whole. */
export const SETUP_TAIL_READ_BYTES = 65_536;

/**
 * The end of the run log once a setup step has failed, redacted. A poll reads at most {@link READ_CHUNK_BYTES} from its
 * offset, so the chunk it saw can stop well short of the failure; this reads the file's own end instead.
 */
export const readSetupLogTail = async (sandbox: Pick<SandboxHandle, "run">, secrets: ReadonlyArray<string>): Promise<string> => {
    const result = await sandbox.run(`tail -c ${String(SETUP_TAIL_READ_BYTES)} ${RUN_LOG_PATH} 2>/dev/null`, {
        cwd: "/home/user",
        timeoutMs: COMMAND_TIMEOUT_MS,
    });

    // A failed read is an error, not an empty log: the caller then keeps the log its poll already has.
    if (result.exitCode !== 0) {
        throw new Error(`Reading the setup log tail exited with ${String(result.exitCode)}.`);
    }

    return redactSecrets(completeTailLines(result.stdout, utf8Length(result.stdout) >= SETUP_TAIL_READ_BYTES), secrets);
};

/**
 * The script ended: turn its status into an outcome, collect diff and summary
 * on success, and kill the sandbox whatever happened.
 */
export const finalizeRun = async (
    sandbox: SandboxHandle,
    input: { agent: CodingAgentId; secrets: ReadonlyArray<string>; status: RunStatus; summary?: string; timeoutMs: number },
): Promise<RunOutcome> => {
    const redact = (text: string): string => redactSecrets(text, input.secrets);
    const outcome: RunOutcome = { status: "failed" };

    try {
        const baseInfo = await sandbox.readFile(BASE_INFO_PATH).catch(() => "");
        const [baseSha, baseBranch] = baseInfo.trim().split("\n", 2);

        if (baseSha?.trim()) {
            outcome.baseSha = baseSha.trim();
        }

        if (baseBranch?.trim()) {
            outcome.baseBranch = baseBranch.trim();
        }

        const { status } = input;

        if (status.kind === "setup-failed") {
            outcome.error = setupFailure(status.step);

            return outcome;
        }

        outcome.exitCode = status.exitCode;

        const summary = input.agent === "codex" ? await sandbox.readFile(CODEX_LAST_MESSAGE_PATH).catch(() => undefined) : input.summary;

        if (summary?.trim()) {
            outcome.summary = redact(summary.trim()).slice(0, 20_000);
        }

        if (status.exitCode === TIMEOUT_EXIT_CODE) {
            outcome.error = `Timed out after ${String(Math.round(input.timeoutMs / 60_000))} minutes`;

            return outcome;
        }

        if (status.exitCode !== 0) {
            outcome.error = `The agent exited with code ${String(status.exitCode)}. See the log for details.`;

            return outcome;
        }

        if (outcome.baseSha) {
            const diff = await sandbox.run(buildDiffCommand(outcome.baseSha), { cwd: REPO_DIR, timeoutMs: COMMAND_TIMEOUT_MS });

            if (diff.exitCode !== 0) {
                outcome.error = redact(describeFailure("git diff", diff));

                return outcome;
            }

            const stat = await sandbox.run(buildDiffStatCommand(outcome.baseSha), { cwd: REPO_DIR, timeoutMs: COMMAND_TIMEOUT_MS });

            outcome.diffTruncated = diff.stdout.length > DIFF_MAX_BYTES;
            outcome.diff = redact(diff.stdout.slice(0, DIFF_MAX_BYTES));
            outcome.diffStat = redact(stat.stdout.trim());
        }

        outcome.status = "succeeded";

        return outcome;
    } catch (error) {
        outcome.error = redact(errorText(error)).slice(0, 2000);

        return outcome;
    } finally {
        await sandbox.kill().catch(() => {});
    }
};

const TOKEN_PROBLEMS: Record<NonNullable<RepoHost["problem"]>, (host: string) => string> = {
    expired: (host) => `your sign-in to ${host} has ended; connect it again in Settings`,
    not_connected: (host) => `connect ${host} in Settings to open pull requests there`,
    unavailable: (host) => `${host} could not be reached with your sign-in; try again later`,
};

export const pullRequestProblem = (input: {
    baseBranch?: string;
    diffTruncated?: boolean;
    host: Pick<RepoHost, "driver" | "problem" | "remote">;
}): string | undefined => {
    const { driver, problem, remote } = input.host;

    // The host adapter declares whether it can open one at all; a host that cannot is told so, not worked around.
    if (driver === undefined || !isHostCapabilityAvailable(driver.view.capabilities, "pullRequest.create")) {
        return "a pull request cannot be opened on this repository's host from here";
    }

    if (problem !== undefined) {
        return TOKEN_PROBLEMS[problem](hostNameOf(driver));
    }

    if (remote.credential === undefined) {
        return `this is not the address of a repository on ${hostNameOf(driver)}`;
    }

    if (!input.baseBranch || input.baseBranch === "HEAD") {
        return "the base branch is unknown";
    }

    if (input.diffTruncated) {
        return "the change is too large to turn into a pull request here";
    }

    return undefined;
};

export interface PullRequestSpec {
    baseBranch: string;
    diff: string;
    /** The person the commits are made as, when they opted in; absent keeps the agent as author. */
    person?: CommitAuthor;
    remote: Required<GitRemote>;
    runId: string;
    title: string;
}

/** Lifetime of the PR sandbox; the PR poller's deadline follows it. */
export const PR_SANDBOX_TIMEOUT_MS = 5 * 60 * 1000;

/** A PR attempt unfinished this long after it was claimed is over, whatever the sandbox says. */
export const PR_BUDGET_MS = PR_SANDBOX_TIMEOUT_MS + 60_000;

/**
 * Start turning a finished run's diff into a pushed branch — in a FRESH sandbox,
 * never the agent's own. The agent ran untrusted code there: it could have left
 * a git hook, a rewritten `.git/config` (a proxy, an `insteadOf`) or a process
 * reading other processes' environments, and the push is the one command that
 * carries the token. A patch cannot plant any of those.
 *
 * Like a run, the work is a detached script (`buildPullRequestScript`) the
 * backend polls with {@link checkPullRequest}, so no action holds the scheduler
 * while git clones and pushes. The token is written to a file the script reads
 * for clone and push only, never into any process's initial environment.
 */
export const startPullRequest = async (
    spec: PullRequestSpec,
    dependencies: { sandboxes: SandboxProvider },
): Promise<{ error?: string; sandboxId?: string }> => {
    const secrets = expandSecrets(secretsOf(spec.remote));
    let sandbox: SandboxHandle | undefined;

    try {
        sandbox = await dependencies.sandboxes.create({ metadata: { purpose: "coding-agent-pr", runId: spec.runId }, timeoutMs: PR_SANDBOX_TIMEOUT_MS });

        await sandbox.writeFile(PATCH_PATH, spec.diff);

        await sandbox.writeFile(GIT_AUTH_PATH, spec.remote.credential.basic);
        await sandbox.writeFile(
            PR_SCRIPT_PATH,
            buildPullRequestScript({
                baseBranch: spec.baseBranch,
                branch: prBranchName(spec.runId),
                message: spec.title,
                person: spec.person,
                remote: spec.remote,
            }),
        );
        await sandbox.startDetached(`bash ${PR_SCRIPT_PATH} > ${PR_LOG_PATH} 2>&1 < /dev/null`, { cwd: "/home/user" });

        return { sandboxId: sandbox.id };
    } catch (error) {
        await sandbox?.kill().catch(() => {});

        return { error: redactSecrets(errorText(error), secrets).slice(0, 1000) };
    }
};

export type PullRequestCheck =
    | { log: string; status: "pending" }
    | { error: string; log: string; status: "failed" }
    | { branch: string; log: string; status: "pushed" };

const PR_FAILURE: Record<string, string> = {
    apply: "The change no longer applies to the base branch.",
    clone: "Could not clone the repository with your sign-in to its host.",
    commit: "Could not commit the change.",
    push: "Could not push the branch. Your sign-in may lack write access to this repository.",
};

/**
 * One poll of a PR script. Once it ended — pushed or failed — the sandbox is
 * killed here; the caller then opens the PR through the host's API (outside any
 * sandbox) or reports the failure.
 */
export const checkPullRequest = async (sandbox: SandboxHandle, input: { runId: string; secrets: ReadonlyArray<string> }): Promise<PullRequestCheck> => {
    const result = await sandbox.run(PR_STATUS_COMMAND, { cwd: "/home/user", timeoutMs: COMMAND_TIMEOUT_MS });
    const newline = result.stdout.indexOf("\n");
    const status = parsePullRequestStatus(newline === -1 ? result.stdout : result.stdout.slice(0, newline));
    const log = redactSecrets(newline === -1 ? "" : result.stdout.slice(newline + 1), input.secrets).trim();

    if (!status) {
        return { log, status: "pending" };
    }

    await sandbox.kill().catch(() => {});

    return status.kind === "pushed"
        ? { branch: prBranchName(input.runId), log, status: "pushed" }
        : { error: PR_FAILURE[status.step] ?? `The pull request step "${status.step}" failed.`, log, status: "failed" };
};

export interface PullRequestApi {
    /** The host's call that opens the PR, made from the backend — never from the sandbox. */
    createPullRequest: (input: { base: string; body: string; head: string; repository: string; title: string }) => Promise<{ url: string }>;
    /** The open pull request already made from this branch, if the host can say. */
    findOpenPullRequest?: (input: { head: string; repository: string }) => Promise<{ url: string } | undefined>;
}

/**
 * The host adapter's pull-request call, bound to the driver's own origin: the token is sent there and nowhere else. A
 * driver that does not declare `createPullRequest` cannot open one, and says so rather than reaching the host itself.
 */
export const pullRequestApiFromDriver = (
    driver: Pick<HostDriver, "apiOrigin" | "authorization" | "createPullRequest" | "findOpenPullRequest" | "headers">,
    token: string,
): PullRequestApi => {
    const create = driver.createPullRequest;

    if (!create) {
        throw new Error("This host's adapter cannot open a pull request");
    }

    const request = createBoundRequester({ authorization: driver.authorization, headers: driver.headers, origin: driver.apiOrigin, token });

    const find = driver.findOpenPullRequest;

    return {
        createPullRequest: async (input) => await create(request, input),
        ...(find && { findOpenPullRequest: async (input: { head: string; repository: string }) => await find(request, input) }),
    };
};

const PULL_REQUEST_FOOTER = "\n\n---\nOpened by a Neore coding-agent run. Review the change before merging.";

/** `maxChars`: the longest description the host takes, when it takes less than a summary can be. */
export const pullRequestBody = (summary: string | undefined, maxChars = Infinity): string => {
    const text = summary?.trim() || "_The agent did not leave a summary._";
    const room = maxChars - PULL_REQUEST_FOOTER.length;

    return `${text.length > room ? `${text.slice(0, room - 1)}…` : text}${PULL_REQUEST_FOOTER}`;
};

/** The final, short step: open the PR for a pushed branch. */
export const openPullRequestForBranch = async (
    input: { baseBranch: string; body: string; branch: string; repository: string; title: string },
    dependencies: PullRequestApi,
): Promise<{ url: string }> => {
    const { repository } = input;
    // A retry after a create whose answer was lost must find the pull request the host may hold, not open a second.
    // The lookup is an aid: when it fails, the create is still the honest next step.
    const existing = await dependencies.findOpenPullRequest?.({ head: input.branch, repository }).catch(() => undefined);

    if (existing) {
        return existing;
    }

    return await dependencies.createPullRequest({
        base: input.baseBranch,
        body: input.body,
        head: input.branch,
        repository,
        title: input.title,
    });
};

/** The log line for a failed create: the host's own reason (untrusted, redacted), and a warning when it may have opened it anyway. */
export const describePullRequestFailure = (error: unknown, secrets: string[]): string => {
    const host = error instanceof HostApiError ? error : undefined;
    const reason = [error instanceof Error ? error.message : String(error), host?.detail].filter(Boolean).join(": ");
    const text = `Could not open the pull request: ${redactSecrets(reason, secrets).slice(0, 1000)}`;

    return host?.unconfirmed
        ? `${text}\nThe host may have opened it anyway: check the repository's pull requests before trying again. A retry looks for an open one first.`
        : text;
};
