# CODING AGENTS — AGENT NOTES

## INVARIANTS

- **Coding agents** (`backend/lunora/coding-agents/`) — `delegateToCodingAgent`
  (chat tool, built-in that defaults to `ask`) and a task's `codingAgent`
  assignee run Claude Code / Codex in an E2B sandbox on the user's BYOK
  `anthropic`/`openai` key. **No action waits for a run** (up to 20 min): a
  scheduled action is dispatched from the SchedulerDO alarm, and Cloudflare
  caps alarms at 15 min wall time. The sandbox runs a detached script
  (`buildRunScript`: clone, install the PINNED CLI, run the agent, write a
  status file); the backend only starts it, polls its log every 4s, and
  finalizes. The tool returns at once; the result lands as a follow-up
  assistant message (`agentName`) on the active branch, and a task round is
  completed by `finishCodingAgentRound`. **A PR is never pushed from the
  agent's sandbox** — the agent ran untrusted code there — it is rebuilt from
  the stored diff in a fresh sandbox, by a detached script polled the same way
  (`startPullRequest` → `pollPullRequest` → GitHub API). Claude runs with `--bare`: without it,
  `-p` executes the repo's `.claude/settings.json` hooks and `.mcp.json`
  servers. CLI flags are cited in `buildAgentCommand`; re-check them when
  bumping `npmVersion`. E2B itself is unit-tested against a fake only.
- **Fix setup** (`setup-fix.ts`) — a poll that sees `setup-failed:<step>` stores
  the step and the capped end of the redacted log (`setupFailure`), read from
  the sandbox's own log (`readSetupLogTail`), not the poll's chunk. A timeout
  drops it. Offered only for steps the repository can break (`FIXABLE_SETUP_STEPS`:
  `repo-setup`). A fix run repeats every step before its agent, so it must skip the
  step it repairs: `claimRun` hands `fixesSetupStep` to `execute.ts`, which passes
  `skipRepoSetup` to `buildRunScript`, which then leaves `.neore/setup` out.
  `startSetupFix` takes the
  task the person edited, after the provider-key check. One fix at a time per failed
  run (`setupFixRunId`, the newest); a fix that ended `failed` or `cancelled` can be
  retried, and every attempt stays in `setupFixRunIds`, shown under the failed run.
  At most 10 attempts per failed run (`MAX_SETUP_FIX_ATTEMPTS`). A fix run carries
  `setupFixOf` back to the run it repairs, for its finish notification.
- **Repository setup runs with no secret in the sandbox.** `.neore/setup`
  (`repoSetupLines` in `commands.ts`) is repository content that executes, so
  it runs after the clone deleted `GIT_AUTH_PATH`, as `SETUP_USER` (no sudo;
  `env -i`; it owns the working tree, never `.git`). Before the key exists its
  processes are killed, the tree is taken back, and `.git` must be the same
  inode (owning the tree lets it swap `.git` for one whose config runs a
  command). Files the agent writes in `/tmp` are created before setup. The script's own env holds no key
  (`agentEnv`): `pollRun` writes it into the 0700 `RUN_DIR` only when the
  script asks (`KEY_WANTED_PATH`), and the script exports it to the agent
  command alone. Never pass the key in `startDetached` envs again. Setup
  failing or timing out does not fail the run; the agent is told.
- **Project repositories** — a project lists the repositories its runs pick
  from, one `projectRepositories` row each, added and edited only by the
  per-row procedures in `projects/functions.ts`; a project delete and the
  erasures in `projects/gdpr.ts` remove rows. Each row copies its project's
  `organizationId`: a move re-stamps it (`updateProject`), and an organization
  erase or the daily sweep re-stamps a row whose project has moved on.
  `url` is `parseRepoUrl(..).cloneUrl`, so it compares equal to a run's
  `repoUrl`; the default is the row with the latest `defaultAt`, else the
  first (`withDefault`), each stamp claimed from the project's counter row
  (`#default`, `stampDefault`). Readers refetch the list: `.global()` writes
  reach no live subscription on another shard. The table is `.global()` (D1, no transactions), so an
  add checks the cap and its project after inserting and takes its row back.
  The task form's run picker (`project-repo-picker.tsx`) reads the picked
  project's list and preselects its default. A run still targets one repository.
- **Setup approval** — repository setup (`.neore/setup`) runs only for a commit a person
  approved, because the script calls the repository's own build tooling: `approveRepoSetup`
  stores the repository (clone form) and the commit id in
  `aiUserPreferences.codingAgentSetupApprovals` (capped, server-written; the field is named
  `setupSha`). `startRun` writes the approved ids of the run's repository to
  `APPROVED_SETUP_PATH`; the script reads `git rev-parse HEAD` and skips setup, with a run-log
  reason naming the commit, when it is not listed. No file means none approved. The script
  writes the commit to a control record (`SETUP_UNAPPROVED_PATH`) only when it skips setup for
  that reason; the poll hands it over beside the key request, `pollRun` validates it as a commit
  id, and `recordPoll` stores it on the run (`setupApprovalSha`). Never derive it from the log:
  clone, install and setup output can print anything. The view carries it as `setupApprovalNeeded`, the setup
  card shows "Approve setup", and the approval clears it. The run it is shown on has already
  started without setup.
