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
  (`startPullRequest` → `pollPullRequest` → the host's API). Claude runs with `--bare`: without it,
  `-p` executes the repo's `.claude/settings.json` hooks and `.mcp.json`
  servers. CLI flags are cited in `buildAgentCommand`; re-check them when
  bumping `npmVersion`. E2B itself is unit-tested against a fake only.
  **Provider terms**: a run uses the person's own API key only, never a subscription token (Anthropic bars routing
  requests through plan credentials; Google bars pooling). The CLI is installed unmodified at the pinned version.
  Hosting Claude Code needs Anthropic's Commercial Terms accepted by the operator.
- **The repository's host** (`repo-host.ts`) — `openRepo` gives a run its driver and a `GitRemote`: the address and
  the owner's own credential, or the address alone. How git signs in there is the driver's `git` member, never a check on the
  host here. The credential is scoped to the server and its folder (`http.<webOrigin>/.extraheader`), so the clone address
  comes from the driver too: git compares the path as written. A connected server gets no redirect followed with it.
- **Fix setup** (`setup-fix.ts`) — a poll that sees `setup-failed:<step>` stores
  the step and the capped end of the redacted log (`setupFailure`), read from
  the sandbox's own log (`readSetupLogTail`), not the poll's chunk. A timeout
  drops it. Offered only for steps the repository can break (`FIXABLE_SETUP_STEPS`:
  `repo-setup`). A fix run repeats every step before its agent, so it must skip the
  step it repairs: `claimRun` hands `fixesSetupStep` to `execute.ts`, which passes
  `skipRepoSetup` to `buildRunScript`, which then leaves `.neore/setup` out. `startSetupFix` takes the task the person edited, after the provider-key check. One fix at a time per failed
  run (`setupFixRunId`, the newest); a fix that ended `failed` or `cancelled` can be
  retried, and every attempt stays in `setupFixRunIds`, shown under the failed run.
  At most 10 attempts per failed run (`MAX_SETUP_FIX_ATTEMPTS`). A fix run carries
  `setupFixOf` back to the run it repairs, for its finish notification.
- **Repository setup runs with no secret in the sandbox.** `.neore/setup` (`repoSetupLines`,
  `commands.ts`) is repository content that executes: after the clone deleted `GIT_AUTH_PATH`,
  as `SETUP_USER` (no sudo, `env -i`, never owning `.git`), then its processes are killed, the
  tree is taken back and `.git` must be the same inode. The key is never in the script's env or
  `startDetached` envs: `pollRun` hands it over once, when the script asks. A failed or timed-out
  setup does not fail the run, but only after a successful hand-back: if process cleanup cannot be
  confirmed or the tree cannot be taken back safely, the run ends as `setup-failed:repo-setup`.
  Detail: `docs/agents/coding-agents-setup.md`.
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
- **Setup approval** — `.neore/setup` runs only for a commit the account approved
  (`approveRepoSetup`, `aiUserPreferences.codingAgentSetupApprovals`). The sandbox's files and log
  are the agent's to forge once it runs: approval intake and the key hand-over are decided by the
  backend (`claimKeyHandover`, `settleKeyHandover`), never by a file or a log line; only a run
  claimed with `keyProtocol` takes part. Detail: `docs/agents/coding-agents-setup.md`.
