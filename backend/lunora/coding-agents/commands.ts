/**
 * Shell commands a coding-agent run executes inside its sandbox.
 *
 * Everything here is pure so the escaping can be tested without a sandbox. The
 * rule the whole file follows: **no secret is ever part of a command string.**
 * A command string is logged (our audit log, the sandbox's process table, the
 * provider's own telemetry); an environment variable is not. The git credential
 * therefore travels through {@link gitAuthExport} and {@link GIT_AUTH_PATH}, and the
 * provider key only through {@link AGENT_KEY_PATH}, written once repository setup
 * has ended. Every argument that carries user text goes through {@link shellQuote}.
 */
import type { HostDriver } from "../source-control/driver";
import { repoOfUrl } from "../source-control/repo-url";

export type CodingAgentId = "claude_code" | "codex";

export type ProviderKeyId = "anthropic" | "openai";

export interface CodingAgentDefinition {
    binary: string;
    /** The environment variable the CLI reads its API key from in non-interactive mode. */
    envVar: string;
    label: string;
    npmPackage: string;
    /**
     * Exact version installed in the sandbox. Pinned so a CLI release cannot
     * change flags or output under us; bump deliberately and re-check the flags
     * in {@link buildAgentCommand} against the docs cited there.
     */
    npmVersion: string;
    /** `aiUserPreferences.providerApiKeys` entry holding the user's own key. */
    providerKey: ProviderKeyId;
    providerLabel: string;
}

export const CODING_AGENTS: Readonly<Record<CodingAgentId, CodingAgentDefinition>> = {
    claude_code: {
        binary: "claude",
        envVar: "ANTHROPIC_API_KEY",
        label: "Claude Code",
        npmPackage: "@anthropic-ai/claude-code",
        npmVersion: "2.1.280",
        providerKey: "anthropic",
        providerLabel: "Anthropic",
    },
    codex: {
        binary: "codex",
        // `codex exec` authenticates from CODEX_API_KEY in CI
        // (https://learn.chatgpt.com/docs/non-interactive-mode, "Authentication").
        envVar: "CODEX_API_KEY",
        label: "OpenAI Codex",
        npmPackage: "@openai/codex",
        npmVersion: "0.156.1",
        providerKey: "openai",
        providerLabel: "OpenAI",
    },
};

/** Wall-clock budget of one run, sandbox included. */
export const RUN_TIMEOUT_MS = 20 * 60 * 1000;

export const missingKeyMessage = (agent: CodingAgentId): string => {
    const { label, providerLabel } = CODING_AGENTS[agent];

    return `${label} runs on your own ${providerLabel} API key. Add it in Settings → Provider keys, then try again.`;
};

export const isCodingAgentId = (value: unknown): value is CodingAgentId => value === "claude_code" || value === "codex";

/** Where the repository is cloned. Fixed, so no path ever comes from input. */
export const REPO_DIR = "/home/user/repo";

/** Codex writes its final message here (`--output-last-message`); it becomes the run summary. */
export const CODEX_LAST_MESSAGE_PATH = "/tmp/neore-agent-last-message.txt";

/** Where a stored diff is written before `git apply` when a PR is opened later. */
export const PATCH_PATH = "/tmp/neore-agent.patch";

export const PROMPT_MAX = 20_000;

/** Bytes of diff kept. A larger change is reported as truncated and cannot be turned into a PR. */
export const DIFF_MAX_BYTES = 256 * 1024;

/**
 * Quote one argument for bash. Single quotes disable every expansion; the only
 * character that needs handling inside them is the single quote itself.
 * A NUL byte cannot be passed through a shell at all, so it is refused rather
 * than silently truncating the argument.
 */
export const shellQuote = (value: string): string => {
    if (value.includes("\0")) {
        throw new Error("Argument contains a NUL byte");
    }

    return `'${value.replaceAll("'", String.raw`'\''`)}'`;
};

export const shellJoin = (argv: ReadonlyArray<string>): string => argv.map((argument) => shellQuote(argument)).join(" ");

// ─── Repository ──────────────────────────────────────────────────────────────

export interface ParsedRepo {
    /** Clone URL, normalised; never carries credentials. */
    cloneUrl: string;
    host: string;
    /** Its address everywhere else in the app (`repo-address.ts`), when it can be on a host a person connects. */
    repository?: string;
}

/** A credential for one server, and what it is for. */
export interface GitCredential {
    /** The value of the Basic sign-in. Also a redaction target. */
    basic: string;
    followRedirects: boolean;
    /** The server's address, with the folder it is mounted under: git offers the credential below it and nowhere else. */
    scope: string;
    /** The token itself, for the host's API and to redact it. */
    token: string;
}

/** A repository as git reaches it. Without a credential, only a public one can be cloned. */
export interface GitRemote {
    /** Never carries a credential. */
    cloneUrl: string;
    credential?: GitCredential;
}

const GITHUB_SHORTHAND = /^[\w.-]+\/[\w.-]+$/u;

const DOT_GIT_SUFFIX = /\.git$/u;
/** `path` without trailing slashes; a loop, not a regex, so a long run of slashes stays linear. */
const withoutTrailingSlashes = (path: string): string => {
    let end = path.length;

    while (end > 0 && path[end - 1] === "/") {
        end -= 1;
    }

    return path.slice(0, end);
};

const COMMIT_SHA = /^[0-9a-f]{40}$/u;

const GITHUB_SEGMENT = /^[A-Za-z0-9][\w.-]{0,99}$/u;

const AZURE_HOST = "dev.azure.com";

/**
 * Azure DevOps puts the organization's name as a user name into the clone address it offers (`https://acme@dev.azure.com/acme/…`).
 * It is no credential, so it is dropped; any other user name stays, to be refused.
 */
const dropAzureUser = (url: URL): void => {
    const [organization = ""] = url.pathname.slice(1).split("/", 1);

    if (url.host === AZURE_HOST && url.username !== "" && url.username.toLowerCase() === organization.toLowerCase()) {
        url.username = "";
    }
};

const withRepo = (repo: Pick<ParsedRepo, "cloneUrl" | "host">): ParsedRepo => {
    const address = repoOfUrl(repo.cloneUrl);

    return { ...repo, ...(address !== undefined && { repository: address }) };
};

/**
 * Validate and normalise a repository URL. HTTPS only (no `ssh://`, `file://`,
 * `ext::` transports — git's `ext` transport runs arbitrary commands), no
 * credentials in the URL (they would land in logs and `.git/config`), and
 * GitHub shorthand `owner/repo` is accepted.
 */
export const parseRepoUrl = (raw: string): ParsedRepo => {
    const input = raw.trim();

    if (GITHUB_SHORTHAND.test(input)) {
        return parseRepoUrl(`https://github.com/${input}`);
    }

    let url: URL;

    try {
        url = new URL(input);
    } catch {
        throw new Error("Repository must be an https:// URL or GitHub owner/repo");
    }

    if (url.protocol !== "https:") {
        throw new Error("Only https:// repository URLs are supported");
    }

    dropAzureUser(url);

    if (url.username || url.password) {
        throw new Error("Do not put credentials in the repository URL; connect GitHub or your Git server in Settings instead");
    }

    if (url.search || url.hash) {
        throw new Error("Repository URL must not have a query string or fragment");
    }

    const host = url.hostname.toLowerCase();

    if (host === "github.com" || host === "www.github.com") {
        // Trailing slashes go first, so `web.git/` loses its `.git` too and never stores as `web.git.git`.
        const segments = withoutTrailingSlashes(url.pathname).replace(DOT_GIT_SUFFIX, "").split("/").filter(Boolean);
        const [owner, repo] = segments;

        if (segments.length !== 2 || !owner || !repo || !GITHUB_SEGMENT.test(owner) || !GITHUB_SEGMENT.test(repo)) {
            throw new Error("GitHub repository URL must look like https://github.com/owner/repo");
        }

        return withRepo({ cloneUrl: `https://github.com/${owner}/${repo}.git`, host: "github.com" });
    }

    // One repository is one stored URL, with or without a slash at its end.
    url.pathname = withoutTrailingSlashes(url.pathname);

    return withRepo({ cloneUrl: url.href, host });
};

const BRANCH = /^[\w./-]{1,200}$/u;

/** A path component git refuses: one that starts with a dot, or ends in `.lock`. */
const BAD_COMPONENT = /(?:^|\/)\.|\.lock(?:\/|$)/u;

/**
 * A branch name safe to hand to git, within `BRANCH`'s character set and the rules `git check-ref-format --branch`
 * applies to it (`BRANCH` is narrower than git, so some names git accepts are refused): no leading dash (an option),
 * no `..` or `//`, no component starting with a dot or ending in `.lock`, no trailing dot or slash. `@` and `{`
 * are outside the character set, so `@{` cannot occur.
 */
export const isValidBranchName = (branch: string): boolean =>
    BRANCH.test(branch) &&
    !branch.startsWith("-") &&
    !branch.startsWith("/") &&
    !branch.endsWith("/") &&
    !branch.endsWith(".") &&
    !branch.includes("..") &&
    !branch.includes("//") &&
    !BAD_COMPONENT.test(branch);

// ─── Environment ─────────────────────────────────────────────────────────────

/** Both forms in which a credential could surface in a log. */
export const secretsOf = ({ credential }: GitRemote): string[] => (credential === undefined ? [] : [credential.token, credential.basic]);

/** The git config key that carries a credential for the addresses below `scope`, and for no other. */
export const extraheaderKey = (scope: string): string => `http.${scope}/.extraheader`;

/**
 * `repo` as git reaches it with the token of the person whose run it is. The credential is for the server of `driver`, which has to be
 * the one the repository's address was opened with (`openHost`); a repository that is not on it, or a host git cannot sign in to, gets
 * the address alone. Cleartext `http` never gets a credential.
 */
export const gitRemoteOf = (
    repo: ParsedRepo,
    { git, normalizeRepository, webOrigin }: Pick<HostDriver, "git" | "normalizeRepository" | "webOrigin">,
    token: string | undefined,
): GitRemote => {
    const address = repo.repository === undefined ? null : normalizeRepository(repo.repository);

    if (!token || git === undefined || address === null) {
        return { cloneUrl: repo.cloneUrl };
    }

    const cloneUrl = git.cloneUrl(address);

    return webOrigin.startsWith("https://") && cloneUrl.startsWith(`${webOrigin}/`)
        ? { cloneUrl, credential: { basic: btoa(`${git.user}:${token}`), followRedirects: git.followRedirects, scope: webOrigin, token } }
        : { cloneUrl: repo.cloneUrl };
};

/**
 * The shell words that hand the credential of {@link GIT_AUTH_PATH} to `git` for the server it is for, without the token ever touching
 * a command line, a remote URL or `.git/config`: `GIT_CONFIG_*` (git >= 2.31) injects config entries per process.
 */
const gitAuthExport = ({ followRedirects, scope }: GitCredential): string =>
    [
        `export GIT_CONFIG_COUNT=${followRedirects ? "1" : "2"}`,
        `GIT_CONFIG_KEY_0=${shellQuote(extraheaderKey(scope))} GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(cat ${GIT_AUTH_PATH})"`,
        ...(followRedirects ? [] : [`GIT_CONFIG_KEY_1=${shellQuote(`http.${scope}/.followRedirects`)} GIT_CONFIG_VALUE_1=false`]),
    ].join(" ");

/**
 * The run script's environment: nothing of ours and no secret. The user's provider key reaches the agent CLI alone,
 * after the repository's setup script has ended ({@link AGENT_KEY_PATH}). Claude Code also names neore as its
 * entrypoint, which it sends in its `User-Agent`.
 */
export const agentEnv = (agent: CodingAgentId): Record<string, string> => {
    return {
        CI: "1",
        ...(agent === "claude_code" && { CLAUDE_CODE_ENTRYPOINT: "neore" }),
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        NO_COLOR: "1",
    };
};

// ─── Commands ────────────────────────────────────────────────────────────────

export const buildCloneCommand = (repo: Pick<GitRemote, "cloneUrl">, branch?: string): string => {
    if (branch !== undefined && !isValidBranchName(branch)) {
        throw new Error("Invalid branch name");
    }

    const argv = ["git", "clone", "--depth", "50", "--single-branch", ...(branch ? ["--branch", branch] : []), "--", repo.cloneUrl, REPO_DIR];

    return shellJoin(argv);
};

/** Where the pinned CLIs are installed: a user-owned npm prefix, since the sandbox user cannot write the global one. */
export const NPM_PREFIX = "/home/user/.neore-agents";

/** Install the pinned CLI unless that exact version is already present (a custom template may ship it). */
export const buildInstallCommand = (agent: CodingAgentId): string => {
    const { npmPackage, npmVersion } = CODING_AGENTS[agent];
    const spec = shellQuote(`${npmPackage}@${npmVersion}`);

    return `npm ls -g --prefix ${NPM_PREFIX} --depth=0 ${spec} >/dev/null 2>&1 || npm install -g --prefix ${NPM_PREFIX} --no-fund --no-audit ${spec}`;
};

/** What the agent is told on top of the user's request. Never starts with `-`, so it cannot read as an option. */
export const buildAgentPrompt = (task: string): string =>
    [
        `You are working in the git repository checked out at ${REPO_DIR}.`,
        "Make the change described below. Leave your changes in the working tree; do not push.",
        "When you are done, reply with a short summary of what you changed and why.",
        "",
        "Task:",
        task,
    ].join("\n");

/** The prompt is written here and read by the run script, so it never passes through a command line. */
export const PROMPT_PATH = "/tmp/neore-agent-prompt.txt";

/**
 * The non-interactive agent invocation, as it appears in the run script. The
 * prompt comes from {@link PROMPT_PATH}, never from the command string.
 *
 * Claude Code — https://code.claude.com/docs/en/headless and
 * https://code.claude.com/docs/en/cli-reference:
 * - `--bare`: skip auto-discovery of hooks, skills, plugins, MCP servers and
 *   CLAUDE.md. Without it a `-p` session RUNS the hooks in the repository's
 *   `.claude/settings.json` and connects its `.mcp.json` servers, with no trust
 *   prompt — untrusted repository content executing with the API key in env.
 *   Bare mode authenticates from `ANTHROPIC_API_KEY` only. That is Anthropic's own
 *   documented flag on the unmodified binary, and the key is the person's own, so a
 *   run never signs in with a Claude account (a hosted run must not use one anyway).
 *   Do not patch the CLI or strip its other sign-in methods to get this effect.
 * - `-p <prompt>`: non-interactive; `--output-format stream-json` needs `--verbose`.
 * - `--permission-mode bypassPermissions` (≡ `--dangerously-skip-permissions`):
 *   nobody is there to answer a prompt; the E2B sandbox is the boundary.
 * - `--no-session-persistence`: nothing written for `--resume`.
 * - Working directory: the process cwd (the script `cd`s into the repo).
 *
 * Codex — https://learn.chatgpt.com/docs/non-interactive-mode and
 * https://learn.chatgpt.com/docs/developer-commands?surface=cli:
 * - `--dangerously-bypass-approvals-and-sandbox`: no approvals and no Codex
 *   sandbox, "only in isolated environments" — Codex's own sandbox may fail
 *   inside containers, and E2B is the isolation.
 * - `--skip-git-repo-check`, `--ephemeral` (no session files),
 *   `--ignore-user-config`, `-C <dir>`, `-o <file>` (final message → summary).
 * - `-` reads the prompt from stdin.
 */
export const buildAgentCommand = (agent: CodingAgentId): string => {
    if (agent === "claude_code") {
        return `claude --bare -p "$(cat ${PROMPT_PATH})" ${shellJoin(["--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions", "--no-session-persistence"])}`;
    }

    return `${shellJoin([
        "codex",
        "exec",
        "--dangerously-bypass-approvals-and-sandbox",
        "--skip-git-repo-check",
        "--ephemeral",
        "--ignore-user-config",
        "-C",
        REPO_DIR,
        "-o",
        CODEX_LAST_MESSAGE_PATH,
        "-",
    ])} < ${PROMPT_PATH}`;
};

// ─── Run script ──────────────────────────────────────────────────────────────

/** The run script's combined output, read incrementally by the poller. */
export const RUN_LOG_PATH = "/tmp/neore-run.log";

/**
 * Private to the sandbox user (mode 0700): the repository's setup script runs as another user and can neither forge
 * a status nor reach the key here.
 */
export const RUN_DIR = "/home/user/.neore-run";

/** Written once, last: `agent:<exit code>` or `setup-failed:<step>`. Its presence means the script ended. */
export const RUN_STATUS_PATH = `${RUN_DIR}/status`;

/** Present while the script waits for the provider key; the poller then writes {@link AGENT_KEY_PATH}. */
export const KEY_WANTED_PATH = `${RUN_DIR}/key-wanted`;

/**
 * Written by the script alone, and only when it decides to skip setup because the commit it cloned is not approved: the
 * verified `git rev-parse HEAD`, on one line. The poll hands it over while the script waits for the key, before the agent
 * exists to write here; nothing printed to the log can set it.
 */
export const SETUP_UNAPPROVED_PATH = `${RUN_DIR}/setup-unapproved`;

/** The provider key, written by the poller once setup has ended, read into the agent's environment and deleted. */
export const AGENT_KEY_PATH = `${RUN_DIR}/agent-key`;

/**
 * Where a script started before the status moved wrote it. The poller reads it only for a run without
 * {@link RUN_DIR}, so a run in flight at a deploy is not failed as a timeout; remove once no such run can exist (more
 * than 21 minutes after that deploy).
 */
export const LEGACY_RUN_STATUS_PATH = "/tmp/neore-run.status";

/** Where the poller stages the key; it is published to {@link AGENT_KEY_PATH} only while the key request is live. */
export const AGENT_KEY_STAGE_PATH = `${RUN_DIR}/agent-key.stage`;

/** Held by the script when it withdraws the key request, and by the poller while it publishes the key. */
const KEY_LOCK_PATH = `${RUN_DIR}/key.lock`;

/** Neither side waits longer than this for the lock. */
const LOCK_WAIT_S = 10;

/**
 * Publishes the staged key atomically, but only while the script still waits for it. The script withdraws its
 * request under the same lock, so a key can no longer land after the wait has expired.
 */
/** The publish command's exit when the script no longer asks for the key: nothing was delivered, and nothing is left staged. */
export const KEY_REQUEST_GONE_EXIT = 3;

export const buildKeyPublishCommand = (): string =>
    `( flock -w ${String(LOCK_WAIT_S)} 9 || { rm -f ${AGENT_KEY_STAGE_PATH}; exit 1; }; if [ -e ${KEY_WANTED_PATH} ] && [ ! -e ${AGENT_KEY_PATH} ]; then mv -f ${AGENT_KEY_STAGE_PATH} ${AGENT_KEY_PATH}; else rm -f ${AGENT_KEY_STAGE_PATH}; exit ${String(KEY_REQUEST_GONE_EXIT)}; fi ) 9> ${KEY_LOCK_PATH}`;

export const RUN_SCRIPT_PATH = "/tmp/neore-run.sh";

/** The Basic credential of a {@link GitCredential}, read and deleted by the clone step before the agent starts. */
export const GIT_AUTH_PATH = "/tmp/neore-git-auth";

/** Base commit and branch of the clone, one per line. */
export const BASE_INFO_PATH = "/tmp/neore-base";

/** The repository's own setup script, relative to its root. Executed directly when executable, else with bash. */
export const REPO_SETUP_FILE = ".neore/setup";

/**
 * The commit ids a person approved to run their `.neore/setup` for this repository, one per line, written by the runner
 * before the script starts. Setup runs only when the clone's commit is listed; a missing or empty file runs none.
 */
export const APPROVED_SETUP_PATH = `${RUN_DIR}/approved-setup`;

/** The longest repository URL an approval stores (its normalised form is checked too). */
export const MAX_APPROVAL_REPO_URL = 2048;

/**
 * The identity of a repository for approvals, writes and lookups alike. GitHub owner and repository names are not case
 * sensitive, so they are lower-cased; another host's path can be, so it is kept as written.
 */
export const approvalRepoKey = (repoUrl: string): string => {
    const { cloneUrl, host } = parseRepoUrl(repoUrl);

    return host === "github.com" ? cloneUrl.toLowerCase() : cloneUrl;
};

/** A git commit id: what an approval names, and what `git rev-parse HEAD` prints in the clone. */
export const isSetupSha = (value: string): boolean => SETUP_SHA.test(value);

const SETUP_SHA = /^[\da-f]{40}$/u;

/** Its output, kept apart from the run log; the agent is pointed at it when setup did not finish. */
export const SETUP_LOG_PATH = "/tmp/neore-setup.log";

/**
 * Disk space held back while repository setup runs and freed when it ends. A build that fills the disk then still
 * leaves room for the key request, the log and the terminal status.
 */
const SPACE_RESERVE_PATH = `${RUN_DIR}/space-reserve`;

/** Setup's output passes through this pipe, into {@link SETUP_LOG_PATH} through a bounded collector. */
const SETUP_FIFO_PATH = `${RUN_DIR}/setup.fifo`;

/** The collector's rolling segments (`.0`, `.1`, `.cur`); the log is built from them. */
const SETUP_SEGMENT_PATH = `${RUN_DIR}/setup-out`;

/** The unprivileged user the repository's setup script runs as: no sudo, no access to the sandbox user's files. */
export const SETUP_USER = "neore-setup";

/** Setup's own budget, inside the run's 20 minutes. */
export const SETUP_TIMEOUT_S = 300;

const CLONE_TIMEOUT_S = 180;
const INSTALL_TIMEOUT_S = 300;

/** Exit code of {@link PGREP_NONE_SCRIPT} when pgrep itself reported no process of the setup user. */
/**
 * The write probe for the PATH check, run as the setup account. `sudo` itself exits 1 when it refuses, as `test` does for "not
 * writable", so the probe answers with exit codes of its own: only {@link WRITE_PROBE_NOT_WRITABLE} is "the account cannot
 * write it"; "writable" and every failure to run the probe (a refusal, a timeout, no `bash` or `test`) are not.
 */
const WRITE_PROBE_SCRIPT = `test -w "$1"; r=$?; [ "$r" -eq 0 ] && exit 42; [ "$r" -eq 1 ] && exit 43; exit 1`;
const WRITE_PROBE_NOT_WRITABLE = 43;

export const PGREP_NONE_EXIT = 42;
/** The same script's exit code when pgrep found one. Any other code (a denial, a failure, a timeout) is neither answer. */
export const PGREP_SOME_EXIT = 43;
const PGREP_NONE_SCRIPT = `pgrep -u "$1" >/dev/null; r=$?; [ "$r" -eq 1 ] && exit ${String(PGREP_NONE_EXIT)}; [ "$r" -eq 0 ] && exit ${String(PGREP_SOME_EXIT)}; exit 1`;
/** Setup's output is kept to its last bytes here, so a noisy script cannot fill the sandbox disk. */
const SETUP_LOG_MAX_BYTES = 1_048_576;
/** The collector's ring: segments of 128 KiB, enough of them to hold the cap and one more segment being evicted. */
const SETUP_SEGMENT_BYTES = 131_072;
const SETUP_SEGMENTS = 9;
const SPACE_RESERVE_MB = 16;
/** What must be free once setup is over, for the agent to work. */
const MIN_FREE_KB = 262_144;
const MIN_FREE_INODES = 2000;
/** How long the output collector gets to finish once setup's processes are gone. */
const COLLECTOR_WAIT_S = 10;
/** Each ownership transfer, and each process kill or scan, is bounded; the loop below tries five times. */
const CHOWN_TIMEOUT_S = 60;
const SCAN_TIMEOUT_S = 10;
/** Reading what the runner got back, as the runner. */
const ACCESS_TIMEOUT_S = 30;
/**
 * Kept free after setup: the -k 10 grace, five rounds of kill + 1 s + scan, one ownership transfer back (about 175 s,
 * all of it bounded above) plus the key wait and the agent's minimum, with room to spare for the terminal status.
 */
const SETUP_RESERVE_S = 380;
/** Setup is skipped when the budget leaves it less than this. */
const MIN_SETUP_S = 30;
/** Most of setup's output copied into the run log: far below {@link READ_CHUNK_BYTES}, so one poll still reaches the agent. */
const SETUP_TAIL_BYTES = 4096;
/** Less than this is left for the agent: record a timeout instead of starting it past the sandbox's lifetime. */
const MIN_AGENT_S = 30;

/** Readable names of the steps a `setup-failed:<step>` status names, for the run's error. */
export const SETUP_STEP_LABELS: Readonly<Record<string, string>> = {
    "agent-key": "handing your API key to the agent",
    clone: "cloning the repository",
    install: "installing the agent CLI",
    "repo-setup": "taking the repository back after its setup script (.neore/setup)",
    "rev-parse": "reading the cloned commit",
};

/**
 * Runs {@link REPO_SETUP_FILE}, when the repository has one, as {@link SETUP_USER} with an empty environment apart from
 * the hints below. At that point no secret exists in the sandbox: the clone has deleted the git credential, and the
 * provider key has not been delivered yet. The setup user owns the working tree but not `.git`. Before the key is
 * requested, every process it left is killed, the tree is taken back, and `.git` must still be the inode the clone
 * made: owning the working tree is enough to swap `.git` for one whose config runs a command in the next `git` call.
 * A sandbox without passwordless sudo cannot separate the users, so setup is skipped there rather than run as the
 * agent's user. Files the agent writes later in `/tmp` exist before setup, so setup cannot take them over.
 *
 * A failure or timeout does not fail the run: whatever setup did install stays, and the agent is told.
 */
const repoSetupLines = (budgetSeconds: number): string[] => {
    const owner = '"$(id -u):$(id -g)"';
    // One interpreter for every script: the executable bit and the shebang are not part of what an approval names.
    const run = `cd ${REPO_DIR} && exec bash ./${REPO_SETUP_FILE}`;
    const env = [
        "env -i",
        `HOME=/home/${SETUP_USER}`,
        'PATH="$BASE_PATH"',
        "LANG=C.UTF-8",
        "TERM=dumb",
        "CI=1",
        "NEORE=1",
        "NEORE_SETUP=fresh",
        `NEORE_REPO_DIR=${REPO_DIR}`,
        // `.git` belongs to another user; git refuses such a repository without this (command-line scope).
        "GIT_CONFIG_COUNT=1",
        "GIT_CONFIG_KEY_0=safe.directory",
        `GIT_CONFIG_VALUE_0=${REPO_DIR}`,
    ].join(" ");
    // An account that already existed may be root, the runner itself or a sudoer: setup needs a plain, separate identity.
    // It also needs no groups beyond its own private one, which is neither root's nor the runner's, so it inherits no
    // access to privileged services or group-protected files.
    const distinctIdentity = [
        `[ "$(id -u ${SETUP_USER})" -ne 0 ]`,
        `[ "$(id -u ${SETUP_USER})" != "$(id -u)" ]`,
        `[ "$(id -G ${SETUP_USER})" = "$(id -g ${SETUP_USER})" ]`,
        `[ "$(id -g ${SETUP_USER})" -ne 0 ]`,
        `[ "$(id -g ${SETUP_USER})" != "$(id -g)" ]`,
        // Not one sudo rule, of any command: `sudo -l` for the account must say it may run nothing.
        `{ sudo -n -l -U ${SETUP_USER} 2>/dev/null | grep -q 'is not allowed to run sudo'; }`,
    ].join(" && ");
    // Runner-side commands resolve through PATH: an entry that setup could write, or any directory above it (it could rename
    // the entry), above where a symlink entry lives (it could retarget it) or above where one points, or one that is
    // relative or inside the checkout, would let it replace them. The typed path and the resolved one are both walked.
    const pathUnsafe = String.raw`path_unsafe() { local d r p IFS=:; case "$PATH" in ""|:*|*:|*::*|*[\*\?\[]*) return 0;; esac; for d in $PATH; do case "$d" in /*) r=$(realpath -m -- "$d") || return 0; case "$r" in ${REPO_DIR}|${REPO_DIR}/*) return 0;; /*) ;; *) return 0;; esac; for p in "$d" "$r"; do while :; do sudo -n -u ${SETUP_USER} bash -c ${shellQuote(WRITE_PROBE_SCRIPT)} _ "$p"; case "$?" in ${String(WRITE_PROBE_NOT_WRITABLE)}) ;; *) return 0;; esac; [ "$p" = / ] && break; q=$(dirname -- "$p") || return 0; [ -n "$q" ] && [ "$q" != "$p" ] || return 0; p=$q; done; done;; *) return 0;; esac; done; return 1; }`;
    // The process check must be usable before setup runs, not only after: it answers 42 (none) or 43 (some) for root.
    const scannerWorks = `{ timeout 10 sudo -n bash -c ${shellQuote(PGREP_NONE_SCRIPT)} _ root; [ "$?" -eq ${String(PGREP_SOME_EXIT)} ]; }`;
    /** Appends a note to the agent's prompt; each `%s` in `text` takes one of `args` (the exit code by default). */
    const note = (text: string, args = '"$setup_exit"'): string => `printf ${shellQuote(String.raw`\n\n${text}\n`)} ${args} >> ${PROMPT_PATH}`;
    /** What `tr` keeps when `iconv` is missing: tab, newline and printable ASCII. */
    const asciiOnly = String.raw`'\11\12\40-\176'`;
    const takeBack = (reason: string): string => `setup_stop ${shellQuote(reason)}`;

    return [
        // Setup's own output is untrusted: each forwarded line carries a plain-text label, so no line of it can be
        // read as an agent event, and the byte cap keeps it well below one poll read.
        // The collector appends what it reads to one of two segments and starts over in the older one when the current is
        // full, so the newest SETUP_LOG_MAX_BYTES are always on disk: a snapshot is readable with the pipe still open (a
        // surviving writer keeps it from ever ending).
        `collect_setup_output() { local s=0 n; : > ${SETUP_SEGMENT_PATH}.0; while :; do dd bs=65536 count=1 of=${SETUP_SEGMENT_PATH}.new 2>/dev/null; [ -s ${SETUP_SEGMENT_PATH}.new ] || break; cat ${SETUP_SEGMENT_PATH}.new >> ${SETUP_SEGMENT_PATH}.$((s % ${String(SETUP_SEGMENTS)})); n=$(stat -c %s ${SETUP_SEGMENT_PATH}.$((s % ${String(SETUP_SEGMENTS)}))); if [ "$n" -ge ${String(SETUP_SEGMENT_BYTES)} ]; then s=$((s + 1)); : > ${SETUP_SEGMENT_PATH}.$((s % ${String(SETUP_SEGMENTS)})); fi; echo $s > ${SETUP_SEGMENT_PATH}.cur; done; }`,
        // Oldest segment first, cut to the newest SETUP_LOG_MAX_BYTES: everything up to the cap is kept, and past it exactly the cap.
        // The collector may still be rotating: a snapshot is taken again if the segment it started from moved meanwhile.
        `setup_snapshot() { local c d i t; t=0; while [ "$t" -lt 5 ]; do c=$(cat ${SETUP_SEGMENT_PATH}.cur 2>/dev/null) || return 0; for i in ${Array.from({ length: SETUP_SEGMENTS }, (_, index) => String(index + 1)).join(" ")}; do cat ${SETUP_SEGMENT_PATH}.$(((c + i) % ${String(SETUP_SEGMENTS)})) 2>/dev/null; done | tail -c ${String(SETUP_LOG_MAX_BYTES)} > ${SETUP_LOG_PATH} 2>/dev/null; d=$(cat ${SETUP_SEGMENT_PATH}.cur 2>/dev/null); [ "$c" = "$d" ] && break; t=$((t + 1)); done; return 0; }`,
        `setup_tail() { setup_snapshot; [ -s ${SETUP_LOG_PATH} ] && { echo 'setup output (last lines; full log: ${SETUP_LOG_PATH})'; tail -n 20 ${SETUP_LOG_PATH} | tail -c ${String(SETUP_TAIL_BYTES)} | { iconv -c -f UTF-8 -t UTF-8 2>/dev/null || tr -cd ${asciiOnly}; } | sed 's/^/setup> /'; echo; }; }`,
        pathUnsafe,
        `setup_stop() { rm -f ${SPACE_RESERVE_PATH}*; echo "repository setup stopped: $1"; setup_tail; finish setup-failed:repo-setup; }`,
        `if [ -f ${REPO_SETUP_FILE} ]; then`,
        `  echo ${shellQuote(`$ ${REPO_SETUP_FILE} (repository setup as ${SETUP_USER}, without secrets, up to ${String(SETUP_TIMEOUT_S / 60)} min)`)}`,
        "  git_id=$(stat -c %i:%u .git 2>/dev/null)",
        // What would run is the whole checkout: the script calls the repository's build tooling, lifecycle scripts and
        // configuration. An approval therefore names the commit (which fixes every file), not the script alone.
        // The script and every directory above it must be real files of the clone: a link anywhere on that path, or one in
        // the tree that leaves it, would run code the commit does not hold.
        `  setup_link=; [ "$(realpath -e -- ${REPO_SETUP_FILE} 2>/dev/null)" = "$PWD/${REPO_SETUP_FILE}" ] || setup_link=1`,
        `  [ -z "$setup_link" ] && [ -n "$(find . -path ./.git -prune -o -type l -exec sh -c 'for l; do t=$(realpath -m -- "$l"); case "$t" in "$PWD"/*) ;; *) echo x; break;; esac; done' sh {} + 2>/dev/null)" ] && setup_link=1`,
        `  setup_sha=$(git rev-parse HEAD 2>/dev/null)`,
        // What setup may use: the run's budget less what hand-back, the key and the agent still need.
        `  setup_s=$((${String(budgetSeconds)} - SECONDS - ${String(SETUP_RESERVE_S)}))`,
        `  [ "$setup_s" -gt ${String(SETUP_TIMEOUT_S)} ] && setup_s=${String(SETUP_TIMEOUT_S)}`,
        `  : > ${CODEX_LAST_MESSAGE_PATH}`,
        // Why setup does not run, in the words of the log and of the agent's note.
        "  skip_reason=; approval_needed=; setup_deadline=0",
        `  if [ -z "$git_id" ]; then skip_reason='the .git directory could not be read'`,
        `  elif [ "$setup_s" -lt ${String(MIN_SETUP_S)} ]; then skip_reason='not enough time was left in the run'`,
        // A link may point outside the commit, so what runs is not what the approval names.
        `  elif [ -n "$setup_link" ]; then skip_reason='the setup script, or a link in the repository, leads outside the commit'`,
        `  elif ! { sudo -n true && command -v pkill && command -v pgrep && ${scannerWorks} && { id -u ${SETUP_USER} || sudo -n useradd -m -s /bin/bash ${SETUP_USER}; } && chmod o+x /home/user && ${distinctIdentity}; } >/dev/null 2>&1; then skip_reason='this sandbox cannot run it as a separate user'`,
        `  elif path_unsafe; then skip_reason='a directory on PATH could not be shown unwritable by the setup account'`,
        // Blocks for the log and the status, and a few directory entries: a build can run out of inodes as well as space.
        `  elif ! { { fallocate -l ${String(SPACE_RESERVE_MB)}M ${SPACE_RESERVE_PATH} || head -c ${String(SPACE_RESERVE_MB * 1_048_576)} /dev/zero > ${SPACE_RESERVE_PATH}; } && touch ${SPACE_RESERVE_PATH}.{1..16}; } 2>/dev/null; then skip_reason='the sandbox has too little free disk space'`,
        // A process the account already has could change the tree while it is handed over.
        `  elif ! { timeout ${String(SCAN_TIMEOUT_S)} sudo -n bash -c ${shellQuote(PGREP_NONE_SCRIPT)} _ ${SETUP_USER}; [ "$?" -eq ${String(PGREP_NONE_EXIT)} ]; }; then skip_reason='a process of the setup account was already running'`,
        // Last, so the person is asked only when approving would let setup run: an unapproved commit on a sandbox that cannot
        // isolate setup is skipped for that reason, with no prompt. Repository code runs only for an approved commit; no list means none.
        `  elif ! { [ -n "$setup_sha" ] && grep -qx "$setup_sha" ${APPROVED_SETUP_PATH}; } 2>/dev/null; then skip_reason="repository commit $setup_sha is not approved to run its setup script"; approval_needed=$setup_sha`,
        "  fi",
        // The control record of that decision (see SETUP_UNAPPROVED_PATH): the commit is the one `git rev-parse HEAD` named above.
        String.raw`  [ -n "$approval_needed" ] && printf '%s\n' "$approval_needed" > ${SETUP_UNAPPROVED_PATH}`,
        '  if [ -z "$skip_reason" ]; then',
        `    sudo -n -u ${SETUP_USER} env HOME=/home/${SETUP_USER} git config --global --add safe.directory ${REPO_DIR} >/dev/null 2>&1`,
        // Setup's output goes through a collector that keeps its last SETUP_LOG_MAX_BYTES: a noisy script cannot fill the disk.
        // The log is opened first and the pipe is held open read-write on fd 8 (not by the collector itself, or it never sees EOF), and the reader is opened here too (fd 9), so no write can come before it, so nothing here can block on a missing reader;
        // setup itself runs under `timeout`, whatever the collector does.
        `    collector=; collector_ok=0; rm -f ${SETUP_FIFO_PATH} ${SETUP_SEGMENT_PATH}.*; { : > ${SETUP_LOG_PATH}; } 2>/dev/null && mkfifo -m 600 ${SETUP_FIFO_PATH} && exec 8<>${SETUP_FIFO_PATH} 9<${SETUP_FIFO_PATH} && { collect_setup_output <&9 9<&- 8>&- & collector=$!; exec 9<&-; } && collector_ok=1`,
        '    if [ "$collector_ok" -ne 1 ]; then',
        "      setup_exit=skipped; skip_reason='its output log could not be set up'",
        // The tree goes to the setup user without `.git`: setup never owns, or can write, any of the repository's git data.
        `    elif timeout ${String(CHOWN_TIMEOUT_S)} sudo -n find ${REPO_DIR} -path ${REPO_DIR}/.git -prune -o -exec chown -h ${SETUP_USER}: {} + && chmod -R go-w ${REPO_DIR}/.git && { writable=$(sudo -n -u ${SETUP_USER} find ${REPO_DIR}/.git -writable -print -quit 2>&1) && [ -z "$writable" ]; }; then`,
        // The hand-over above took time of its own: what setup gets is what is left after it, less the reserve.
        `      setup_s=$((${String(budgetSeconds)} - SECONDS - ${String(SETUP_RESERVE_S)}))`,
        `      [ "$setup_s" -gt ${String(SETUP_TIMEOUT_S)} ] && setup_s=${String(SETUP_TIMEOUT_S)}`,
        `      if [ "$setup_s" -ge ${String(MIN_SETUP_S)} ]; then`,
        "        setup_t0=$SECONDS",
        `        timeout -k 10 "$setup_s" sudo -n -u ${SETUP_USER} -- ${env} bash -c ${shellQuote(run)} >&8 2>&1 < /dev/null`,
        "        setup_exit=$?",
        // 124 and 137 are also what a script can exit with: the deadline fired only if the time it was given has passed.
        `        case "$setup_exit" in 124 | 137) [ "$((SECONDS - setup_t0))" -ge "$((setup_s - 1))" ] && setup_deadline=1;; esac`,
        "      else",
        "        setup_exit=skipped; skip_reason='not enough time was left in the run'",
        "      fi",
        "    else",
        "      setup_exit=1; echo 'could not hand the working tree to the setup user' >&8",
        "    fi",
        // `sudo` itself exits 1 on a denial, as pgrep does for "no match", so the check answers with an exit code of its own:
        // a failure, a denial, a surviving process or a timeout is never "no processes left".
        "    setup_gone=0",
        `    for _ in 1 2 3 4 5; do timeout ${String(SCAN_TIMEOUT_S)} sudo -n pkill -KILL -u ${SETUP_USER}; sleep 1; timeout ${String(SCAN_TIMEOUT_S)} sudo -n bash -c ${shellQuote(PGREP_NONE_SCRIPT)} _ ${SETUP_USER}; [ "$?" -eq ${String(PGREP_NONE_EXIT)} ] && { setup_gone=1; break; }; done`,
        `    [ "$setup_gone" -eq 1 ] || ${takeBack("could not confirm that its processes ended")}`,
        // The space is freed before the pipe is closed, so the collector can still write what it holds; a writer that
        // outlives the check above would keep it from ever ending, so it gets a deadline.
        `    rm -f ${SPACE_RESERVE_PATH}*; exec 8>&-`,
        '    if [ -n "$collector" ]; then',
        `      for _ in $(seq 1 ${String(COLLECTOR_WAIT_S * 2)}); do kill -0 "$collector" 2>/dev/null || break; sleep 0.5; done`,
        `      if kill -0 "$collector" 2>/dev/null; then kill "$collector"; ${takeBack("could not collect its output")}; fi`,
        '      wait "$collector" || echo "some of the setup output could not be saved"',
        "    fi",
        "    setup_snapshot",
        // Only what the setup user owns is taken: a hard link it made to a file of someone else keeps its owner, and then
        // the run stops rather than hand it to the agent.
        `    timeout ${String(CHOWN_TIMEOUT_S)} sudo -n chown -R -h --from=${SETUP_USER}: ${owner} ${REPO_DIR} || ${takeBack("could not take the working tree back")}`,
        // `find` must succeed and print nothing: its failure is not an empty tree.
        `    foreign=$(timeout ${String(CHOWN_TIMEOUT_S)} sudo -n find ${REPO_DIR} -not -uid "$(id -u)" -print -quit 2>&1); [ "$?" -eq 0 ] && [ -z "$foreign" ] || ${takeBack("a file in the working tree belongs to neither user, or could not be checked")}`,
        // The runner must be able to read and enter what it received (`-readable` and `-executable` ask the kernel as this user):
        // a directory without owner search permission, or a file without owner read, would fail the agent and the diff.
        String.raw`    unusable=$(timeout ${String(ACCESS_TIMEOUT_S)} find ${REPO_DIR} \( -type d \( ! -readable -o ! -executable \) -o -type f ! -readable \) -print -quit 2>&1); [ "$?" -eq 0 ] && [ -z "$unusable" ] || ${takeBack("the working tree is not readable by the agent after setup")}`,
        // What the build left: the agent needs room to edit and build, not only the control files' reserve.
        `    [ "$(df -Pk /home/user | awk 'NR==2 {print ($4 >= ${String(MIN_FREE_KB)}) ? "ok" : "no"}')" = ok ] && [ "$(df -Pi /home/user | awk 'NR==2 {print ($2 == 0 || $4 >= ${String(MIN_FREE_INODES)}) ? "ok" : "no"}')" = ok ] || ${takeBack("setup left too little disk space for the agent")}`,
        "    git_after=$(stat -c %i:%u .git 2>/dev/null)",
        `    [ -n "$git_after" ] && [ "$git_after" = "$git_id" ] || ${takeBack("the .git directory changed or could not be checked")}`,
        '    case "$setup_exit" in',
        "      0)",
        '        echo "repository setup finished after $SECONDS s of the run"',
        `        ${note(`The repository's setup script (${REPO_SETUP_FILE}) ran before you started (exit code %s); its output is in ${SETUP_LOG_PATH}.`)} ;;`,
        "      124 | 137)",
        "        setup_tail",
        '        if [ "$setup_deadline" -eq 1 ]; then',
        `          echo "repository setup hit its $setup_s-second limit; the agent starts anyway"`,
        `          ${note(`Note: the repository's setup script (${REPO_SETUP_FILE}) was stopped at its %s-second limit (exit code %s). Its output is in ${SETUP_LOG_PATH}. Dependencies may be missing or only partly installed.`, '"$setup_s" "$setup_exit"')}`,
        "        else",
        '          echo "repository setup exited with $setup_exit; the agent starts anyway"',
        `          ${note(`Note: the repository's setup script (${REPO_SETUP_FILE}) failed (exit code %s). Its output is in ${SETUP_LOG_PATH}. Dependencies may be missing or only partly installed.`)}`,
        "        fi ;;",
        "      skipped)",
        '        echo "repository setup skipped: $skip_reason"',
        `        ${note(`Note: the repository's setup script (${REPO_SETUP_FILE}) was not run (%s); dependencies are not installed.`, '"$skip_reason"')} ;;`,
        "      *)",
        "        setup_tail",
        '        echo "repository setup exited with $setup_exit; the agent starts anyway"',
        `        ${note(`Note: the repository's setup script (${REPO_SETUP_FILE}) failed (exit code %s). Its output is in ${SETUP_LOG_PATH}. Dependencies may be missing or only partly installed.`)} ;;`,
        "    esac",
        "  else",
        '    echo "repository setup skipped: $skip_reason"',
        `    setup_exit=skipped; ${note(`Note: the repository's setup script (${REPO_SETUP_FILE}) was not run (%s); dependencies are not installed.`, '"$skip_reason"')}`,
        "  fi",
        `  rm -f ${SPACE_RESERVE_PATH}*`,
        "fi",
    ];
};

/**
 * The script that performs a whole run inside the sandbox, detached from any
 * backend action: clone, install the pinned CLI, run the repository's setup
 * script, receive the provider key, run the agent, record the outcome. The
 * backend only starts it, polls its files, and hands over the key when asked.
 *
 * No secret is in the script's own environment — a process's initial
 * environment stays readable in `/proc/<pid>/environ` for its whole life. The
 * clone runs in a subshell that reads the git credential from
 * {@link GIT_AUTH_PATH}, deletes it, and exports it only to `git`. The provider
 * key is requested only after repository setup ended ({@link KEY_WANTED_PATH}),
 * read from {@link AGENT_KEY_PATH}, deleted, and exported to the agent alone.
 * The agent's timeout is what is left of `timeoutSeconds` since the script began.
 * `skipRepoSetup` leaves the repository's setup script out; the key hand-off stays.
 */
export const buildRunScript = (input: {
    agent: CodingAgentId;
    branch?: string;
    remote: GitRemote;
    /** Leave out {@link REPO_SETUP_FILE}, e.g. for a run that fixes a failed repository setup. */
    skipRepoSetup?: boolean;
    timeoutSeconds: number;
}): string => {
    const { envVar, label } = CODING_AGENTS[input.agent];
    const { credential } = input.remote;
    const budgetSeconds = Math.max(60, Math.floor(input.timeoutSeconds));

    return [
        "#!/bin/bash",
        "set -u",
        `mkdir -p -m 700 ${RUN_DIR} && chmod 700 ${RUN_DIR} || { echo 'could not create the private run directory'; exit 1; }`,
        `chmod 600 ${PROMPT_PATH}`,
        'BASE_PATH="$PATH"',
        `export PATH=${NPM_PREFIX}/bin:$PATH GIT_TERMINAL_PROMPT=0`,
        `finish() { rm -f ${SPACE_RESERVE_PATH}*; echo "$1" > ${RUN_STATUS_PATH}; exit 0; }`,
        "cd /home/user",
        `echo ${shellQuote(`$ git clone ${input.remote.cloneUrl}${input.branch ? ` (branch ${input.branch})` : ""}`)}`,
        `( ${credential === undefined ? "" : `if [ -s ${GIT_AUTH_PATH} ]; then ${gitAuthExport(credential)}; fi; `}rm -f ${GIT_AUTH_PATH}; timeout ${String(CLONE_TIMEOUT_S)} ${buildCloneCommand(input.remote, input.branch)} ) || { rm -f ${GIT_AUTH_PATH}; finish setup-failed:clone; }`,
        `rm -f ${GIT_AUTH_PATH}`,
        `cd ${REPO_DIR} || finish setup-failed:clone`,
        `{ git rev-parse HEAD && git rev-parse --abbrev-ref HEAD; } > ${BASE_INFO_PATH} || finish setup-failed:rev-parse`,
        `echo ${shellQuote(`$ install ${label} ${CODING_AGENTS[input.agent].npmVersion}`)}`,
        `timeout ${String(INSTALL_TIMEOUT_S)} bash -c ${shellQuote(buildInstallCommand(input.agent))} > /tmp/neore-install.log 2>&1 || { tail -n 20 /tmp/neore-install.log; finish setup-failed:install; }`,
        ...(input.skipRepoSetup ? [`echo ${shellQuote(`repository setup (${REPO_SETUP_FILE}) skipped for this run`)}`] : repoSetupLines(budgetSeconds)),
        `[ "$((${String(budgetSeconds)} - SECONDS))" -lt ${String(MIN_AGENT_S)} ] && finish agent:${String(TIMEOUT_EXIT_CODE)}`,
        // A full disk would fail this write: the space reserved for setup is freed by then, but the failure still gets a cause.
        // The lock must work before a key is asked for: without it, publishing and withdrawing could race.
        `( flock -w ${String(LOCK_WAIT_S)} 9 ) 9> ${KEY_LOCK_PATH} || { echo 'the key hand-over lock does not work in this sandbox'; finish setup-failed:agent-key; }`,
        `touch ${KEY_WANTED_PATH} || { echo 'could not write the key request: no space left on the sandbox disk?'; finish setup-failed:agent-key; }`,
        `while [ ! -s ${AGENT_KEY_PATH} ]; do [ "$((${String(budgetSeconds)} - SECONDS))" -le ${String(MIN_AGENT_S)} ] && { ( flock -w ${String(LOCK_WAIT_S)} 9 || echo 'the key lock could not be taken; withdrawing without it'; if [ -e ${AGENT_KEY_STAGE_PATH} ]; then echo 'the provider key was staged but could not be published'; else echo 'no provider key arrived before the time of the run was nearly used up'; fi; rm -f ${KEY_WANTED_PATH} ${AGENT_KEY_STAGE_PATH} ${AGENT_KEY_PATH} ) 9> ${KEY_LOCK_PATH}; finish setup-failed:agent-key; }; sleep 1; done`,
        `rm -f ${KEY_WANTED_PATH}; agent_key=$(cat ${AGENT_KEY_PATH}); rm -f ${AGENT_KEY_PATH}`,
        `agent_s=$((${String(budgetSeconds)} - SECONDS)); [ "$agent_s" -lt ${String(MIN_AGENT_S)} ] && finish agent:${String(TIMEOUT_EXIT_CODE)}`,
        `echo ${shellQuote(`$ ${label}`)}`,
        `${envVar}="$agent_key" timeout "$agent_s" ${buildAgentCommand(input.agent)} 2>&1`,
        'finish "agent:$?"',
        "",
    ].join("\n");
};

export type RunStatus = { exitCode: number; kind: "agent" } | { kind: "setup-failed"; step: string };

/** Parses {@link RUN_STATUS_PATH}; `undefined` while the script is still running. */
export const parseRunStatus = (raw: string): RunStatus | undefined => {
    const value = raw.trim();

    if (value.startsWith("agent:")) {
        const exitCode = Number.parseInt(value.slice("agent:".length), 10);

        return { exitCode: Number.isNaN(exitCode) ? 1 : exitCode, kind: "agent" };
    }

    if (value.startsWith("setup-failed:")) {
        return { kind: "setup-failed", step: value.slice("setup-failed:".length) || "setup" };
    }

    return undefined;
};

/** `timeout(1)` exits 124 when it killed the command. */
export const TIMEOUT_EXIT_CODE = 124;

export const READ_CHUNK_BYTES = 256 * 1024;

/** Header line on a poll while the script waits for the provider key. */
export const KEY_WANTED_MARK = "key-wanted";

/**
 * The status (possibly empty), {@link KEY_WANTED_MARK} or an empty line, the approval request ({@link SETUP_UNAPPROVED_PATH},
 * only beside the mark) or an empty line, and up to {@link READ_CHUNK_BYTES} of log from
 * byte `offset`.
 */
/** `tr`'s argument for a newline, as the shell sees it. */
const NEWLINE_ARG = String.raw`'\n'`;

export const buildPollCommand = (offset: number): string => {
    if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new Error("Invalid log offset");
    }

    // The private directory marks a run of this protocol (the runner creates it before the script starts); only a run
    // without it, started by the earlier script, is read from the shared legacy path.
    // The approval request is read only in the same breath as the key request: the script waits for the key before it starts
    // the agent, so nothing the agent could write reaches the poll.
    return `if [ -d ${RUN_DIR} ]; then cat ${RUN_STATUS_PATH} 2>/dev/null; else cat ${LEGACY_RUN_STATUS_PATH} 2>/dev/null; fi; echo; if [ ! -e ${RUN_STATUS_PATH} ] && [ -e ${KEY_WANTED_PATH} ] && [ ! -e ${AGENT_KEY_PATH} ]; then printf ${KEY_WANTED_MARK}; echo; head -n 1 ${SETUP_UNAPPROVED_PATH} 2>/dev/null | head -c 41 | tr -d ${NEWLINE_ARG}; echo; else echo; echo; fi; tail -c +${String(offset + 1)} ${RUN_LOG_PATH} 2>/dev/null | head -c ${String(READ_CHUNK_BYTES)}`;
};

/** Stage everything (the agent may also have committed) and diff against the clone's HEAD. */
export const buildDiffCommand = (baseSha: string): string => {
    if (!COMMIT_SHA.test(baseSha)) {
        throw new Error("Invalid base commit");
    }

    return `git add -A && git diff --cached --binary ${baseSha} | head -c ${String(DIFF_MAX_BYTES + 1)}`;
};

export const buildDiffStatCommand = (baseSha: string): string => {
    if (!COMMIT_SHA.test(baseSha)) {
        throw new Error("Invalid base commit");
    }

    return `git diff --cached --stat ${baseSha} | tail -n 60`;
};

/** The branch a run's PR is pushed to. Derived from the run id, never from input. */
const NON_ALPHANUMERIC = /[^A-Za-z0-9]/gu;

export const prBranchName = (runId: string): string => `neore/agent-${runId.replaceAll(NON_ALPHANUMERIC, "").slice(-12).toLowerCase()}`;

/** Hooks never run in a PR checkout: the patch is untrusted, and the push carries the token. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** The agent's own identity: the fixed bot author, and the co-author when a person is the author. */
const AGENT_IDENTITY = { email: "agent@users.noreply.neore.chat", name: "Neore Agent" } as const;

/** The person a commit is made as (opt-in). Absent: the agent is the author. */
export type CommitAuthor = { email: string; name: string };

/**
 * Commit the applied patch on {@link prBranchName}. By default the author is the
 * fixed agent identity. With a `person`, the commit is made as them and the agent
 * is named as co-author in the message trailer. The message is quoted like any input.
 */
export const buildCommitCommand = (branch: string, message: string, person?: CommitAuthor): string => {
    if (!isValidBranchName(branch)) {
        throw new Error("Invalid branch name");
    }

    const author = person ?? AGENT_IDENTITY;
    const fullMessage = person ? `${message}\n\nCo-authored-by: ${AGENT_IDENTITY.name} <${AGENT_IDENTITY.email}>` : message;

    return [
        shellJoin(["git", "checkout", "-q", "-B", branch]),
        shellJoin(["git", ...NO_HOOKS, "-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "-q", "-m", fullMessage]),
    ].join(" && ");
};

export const buildPushCommand = (branch: string): string => {
    if (!isValidBranchName(branch)) {
        throw new Error("Invalid branch name");
    }

    return shellJoin(["git", ...NO_HOOKS, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
};

export const buildApplyPatchCommand = (): string => shellJoin(["git", "apply", "--index", "--whitespace=nowarn", PATCH_PATH]);

// ─── Pull-request script ─────────────────────────────────────────────────────

export const PR_SCRIPT_PATH = "/tmp/neore-pr.sh";

export const PR_LOG_PATH = "/tmp/neore-pr.log";

/** Written once, last: `pushed` or `failed:<step>`. */
export const PR_STATUS_PATH = "/tmp/neore-pr.status";

/**
 * Turn a stored diff into a pushed branch, inside a FRESH sandbox, detached
 * from any backend action (the backend polls {@link PR_STATUS_PATH}).
 *
 * The sandbox holds nothing untrusted beyond the patch: no agent ever ran in
 * it. Still, the credential stays out of the script's own environment — it is
 * read from {@link GIT_AUTH_PATH} into a subshell for exactly the two commands
 * that talk to the host (clone, push), hooks are disabled for commit and push,
 * and the file is deleted on every exit path.
 */
export const buildPullRequestScript = (input: {
    baseBranch: string;
    branch: string;
    message: string;
    person?: CommitAuthor;
    remote: Required<GitRemote>;
}): string => {
    const withAuth = (command: string): string => `( ${gitAuthExport(input.remote.credential)}; timeout ${String(CLONE_TIMEOUT_S)} ${command} )`;

    return [
        "#!/bin/bash",
        "set -u",
        "export GIT_TERMINAL_PROMPT=0",
        `finish() { rm -f ${GIT_AUTH_PATH}; echo "$1" > ${PR_STATUS_PATH}; exit 0; }`,
        "cd /home/user",
        `echo ${shellQuote(`$ git clone ${input.remote.cloneUrl} (branch ${input.baseBranch})`)}`,
        `${withAuth(buildCloneCommand(input.remote, input.baseBranch))} || finish failed:clone`,
        `cd ${REPO_DIR} || finish failed:clone`,
        "echo '$ git apply'",
        `${buildApplyPatchCommand()} || finish failed:apply`,
        `echo ${shellQuote(`$ git commit on ${input.branch}`)}`,
        `${buildCommitCommand(input.branch, input.message, input.person)} || finish failed:commit`,
        `echo ${shellQuote(`$ git push origin ${input.branch}`)}`,
        `${withAuth(buildPushCommand(input.branch))} || finish failed:push`,
        "finish pushed",
        "",
    ].join("\n");
};

export type PullRequestScriptStatus = { kind: "pushed" } | { kind: "failed"; step: string };

/** Parses {@link PR_STATUS_PATH}; `undefined` while the script is still running. */
export const parsePullRequestStatus = (raw: string): PullRequestScriptStatus | undefined => {
    const value = raw.trim();

    if (value === "pushed") {
        return { kind: "pushed" };
    }

    if (value.startsWith("failed:")) {
        return { kind: "failed", step: value.slice("failed:".length) || "unknown" };
    }

    return undefined;
};

export const PR_STATUS_COMMAND = `cat ${PR_STATUS_PATH} 2>/dev/null; echo; tail -c 4000 ${PR_LOG_PATH} 2>/dev/null`;
