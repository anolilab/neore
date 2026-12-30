# neore CLI

`@neore/cli` is the `neore` command-line client for the public v1 API. It is a
thin Node program (no backend or web imports): every command except `code` is one or more
HTTP calls to `/api/v1/*` on the backend origin, authenticated with an API key.
The route table behind those calls is `backend/lunora/public-api/routes.ts`,
which also serves `/api/v1/openapi.json`. User-facing docs: [`docs/api.mdx`](../../docs/api.mdx).

## Authentication

An API key is the only credential. Create one in **Settings → API keys**
(a read and a write scope per resource) and save it:

```bash
neore login --api-url https://api.example.com   # prompts for the key, or reads it from stdin
neore whoami                                     # the key's user and scopes
neore doctor                                     # config, connectivity, key validity
neore logout
```

Sign in by code instead of pasting a key (works over SSH: no browser and no
local port are used on the machine running the CLI):

```bash
neore login --device --api-url https://api.example.com
# prints a URL and a short code; open the URL on any device, sign in, and approve the code
```

The API URL must be `https://` (`http://` only for localhost). The approval mints
a read-only API key named `Neore CLI on <hostname>` (valid for a year; revoke it
in Settings -> API keys) and saves it like a pasted key. Codes live 30 minutes
and the CLI polls every 5 seconds, slower when the server asks. A denied,
expired or already used code exits 1 with a message that says which. If the new
key cannot be checked or saved, the CLI asks the server to revoke it and says
so. `--device` and `--key` cannot be combined.

- The key is stored in the OS config directory with mode `0600`;
  `neore doctor` flags a looser file.
- `NEORE_API_URL` and `NEORE_API_KEY` override the saved file, for CI. So do
  `--api-url` and `--api-key`, but a flag ends up in shell history, so prefer
  the prompt or stdin.
- The API URL is the **backend** origin (the one the web app's `VITE_LUNORA_URL`
  points at), not the web origin.
- Keys work on `/api/v1` only; they cannot call the app's RPC endpoints.

## Commands

`neore --help` is the reference. Every command takes `--json` (NDJSON for
streams).

| Area      | Commands                                                                                                                                                                 |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Account   | `login`, `logout`, `whoami`, `doctor`, `usage [--days N] [--by day\|model\|project\|skill]`                                                                              |
| Chat      | `chat [prompt]` (no prompt opens an interactive session), `models`                                                                                                       |
| Code      | `code [prompt] [--plain] [--agent-path FILE]` (the local agent, see below)                                                                                               |
| Threads   | `thread start <prompt> [--effort N] [--wait]`, `thread send <id> <prompt> [--effort N] [--fresh] [--wait]`, `threads ls`, `threads show <id>`, `threads rm <id> [--yes]` |
| Skills    | `skills ls`, `skills run <slug> [input]`                                                                                                                                 |
| Tasks     | `tasks ls`, `tasks create`, `tasks run <id>`, `tasks status <id>`                                                                                                        |
| Workflows | `workflows ls`, `workflows show <id>`, `workflows run <id> [name=value …] [--wait]`, `workflows status <run-id>`, `workflows cancel <run-id>`                            |
| Knowledge | `kb upload <file>`, `kb ls`, `kb search <query>`                                                                                                                         |
| Policy    | `policy show [--org ID]`, `policy check <file\|->` (offline, no key needed)                                                                                              |

`computers ls` lists your paired computers with the coding agents and folders you
approved there; `thread start --computer ID --folder ID --agent KEY` starts one
of them, and `thread send` works for a thread on a computer too (without `-m`,
`--effort` and `--fresh`). The key needs `computer_chats:write`, `--wait` also
`computer_chats:read`, and the computer its own switch for API keys. What the
agent asks is answered at that computer. After an answer that was lost, look for
the thread before you send again: a second start starts a second agent.

`thread send --fresh` clears the thread's model context before the prompt, as
`/clear` does in the app: the earlier messages stay in the thread and are not
sent to the model. Only the thread's owner can, and not while a reply is running;
a refused send saves nothing.

Exit codes: 0 ok, 1 error, 2 usage, 3 auth or missing scope, 4 not found,
5 rate or daily limit, 6 network. `thread start` and `thread send` keep 1 for a
run that failed: a generic error exits 2 instead (3-6 are unchanged), as does
a `--wait` that ended without a finished reply (read it later with
`neore threads show <id>`). Both read the prompt from stdin when it is piped.

`policy show` lists the policy of each organization your account belongs to (or one,
with `--org <id>`): models and providers allowed, the permission cap, the chat mode
ceiling, the managed settings, the telemetry switch, the revision and your role. A key has no active
organization, so the command names them; it needs `models:read` (the default scope, and
that of a `login --device` key) and reads `GET /api/v1/policy`. Changing a policy is the
owner's job in the app.

`policy check <file>` validates an organization policy DOCUMENT offline, with the
parser a save applies (`@neore/ai/organization-policy`, bundled into `dist`; the CLI
still imports no backend or web code). `-` reads stdin. Exit 0: the document is valid,
with a warning for each search model or provider the lists leave out (`bge-m3`,
`bge-reranker-base`, `cloudflare`: search falls back to keywords); exit 1: it is
refused, with the reason. It is not a prediction of a save: the server also needs an
owner of the active organization and the current revision, and decides on its own.
A setting that is no longer managed (`dailyBriefEnabled`: the daily brief is each
person's own choice) is accepted and ignored, with a warning; a save drops it.
`--json` prints `{ ok, warnings, ignored | error }`, where `ok` means the document is valid.

`kb upload` goes over the TUS upload route (`/api/v1/uploads`, which needs a key
with `knowledge:write`), like every other upload in the stack.

### `neore code`

`neore code [prompt]` works on the files of the current folder with Neore's own
coding agent. It makes no API call and does not use the key of `neore login`.
It starts `neore-host agent --root <current folder> --secrets-stdin`, found on
the `PATH` (`neore-host.exe` on Windows) or at `--agent-path <file>`; it never
downloads it. The only options are the prompt, `--agent-path` and `--plain`: any
other flag is refused, so a run never starts without one you gave.

It has two faces. With no prompt, a terminal opens the **full-screen view**
(below). A prompt argument, a pipe, `--plain`, `TERM=dumb` and a terminal that
does not answer where its cursor is get the **line client**: text line by line,
with `Allow once? [y/N]` for each request. What both share:

- Limits: the agent's file tools stay inside the current folder. Its shell
  commands run in the operating-system sandbox, which limits what they can
  _change_, not what they can read; with `allowUnsandboxed` in your `agent.json`
  they run with no sandbox at all.
- Keys: `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are taken from your environment
  and written to the agent's first input line, never to its arguments or its
  environment, and never printed. `OPENAI_BASE_URL` alone works for a local
  server. The key of `neore login` is never passed to the agent, and it is also
  removed from the agent's environment.
- What this does not hide: the CLI stays alive as the agent's parent with your
  environment. On macOS a sandboxed command can read a parent's environment
  (`sysctl kern.procargs2`), so a key that is in your shell's environment is
  readable that way, exactly as it is for any other program you start from that
  shell. Linux's sandbox covers it. The agent removes the values it was given
  from what a command prints, but not a copy anyone makes elsewhere.

The line client:

- Output: the answer goes to stdout; tool lines, notices and questions go to
  stderr. Control characters and key values are removed from agent text. Where a
  person can be asked (stdin, stdout and stderr all terminals), every row of
  agent text starts with `| ` (`|+` where a long line goes on), so a row without it is always the CLI's own and
  the agent cannot print a question of its own that looks like the CLI's.
- Permissions: each request is asked as `Allow once? [y/N]` on a line of its own,
  after the whole request is shown, hidden characters written as `<U+202E>` (a request over 20,000 characters is denied,
  never approved unseen). Anything typed before the question appears is thrown
  away, and only `y` or `yes` allows. A question is withdrawn when the turn ends,
  the agent stops, or 5 minutes pass (the agent declines it then). With stdin,
  stdout or stderr piped nothing is asked and every request is denied. There is
  no option that allows everything.
- No prompt on a terminal opens a session of turns, one line each; a piped prompt
  is read from stdin. End of input ends the agent.
- Ctrl-C: the first press in a turn cancels it (a one-shot run exits 130; a
  session stays open and its exit code is 0), the next stops the agent (input
  closed and asked to stop; ended by force after 8 seconds, with `taskkill /T /F`
  on Windows), a further one ends it at once. If whatever reads stdout goes away
  (`neore code "..." | head -1`) the turn is cancelled, the agent is stopped and
  the run ends quietly with exit 0.
- Exit codes: 0 done, 1 the model could not answer, the agent failed or stopped,
  2 usage (an unknown flag, no agent found, no model key), 130 cancelled.

#### The full-screen view

```text
> fix the failing test
| I will run it first.
: [done] Run: pnpm test
: ... 40 rows folded, Ctrl-O shows them
-- Working 12 s. Ctrl-C cancels --------------------------
> the next message, sent when this turn ends
model Sonnet | context 12% | mode Default | branch main | folder ~/project
```

- **Whose words.** The first two characters of a row are only ever written by the
  CLI: `>` you, `|` the agent, `:` a tool, `~` the agent's thinking and log, `*`
  Neore. An answer that copies a question or a notice stays behind its `|`.
  Escape sequences, invisible characters and the values of your model keys are
  removed from everything the agent sends.
- **Permission.** A request takes the whole screen and shows every part of what the
  agent sent, with line numbers. Hidden characters, and letters that would merge
  with the next one, are written as `<U+202E>`. Read it to the end (Space,
  PageDown), then **Ctrl-Y** allows it once and **Ctrl-N** declines. Both work only
  once your terminal has confirmed the page and nothing was typed for a moment, so
  nothing typed ahead, pasted or held down answers. After an allow the next one
  takes a little longer. A request is declined without asking when it is over
  20,000 characters or cannot be shown exactly as it was sent. No answer within 5
  minutes declines. Nothing allows everything.
- **Commands** (`/help` lists them with the keys): `/sessions` lists the saved
  sessions of this folder and opens one, `/new`, `/model`, `/mode`, `/effort`,
  `/processes` lists the agent's background processes and stops one (Ctrl-X),
  `/copy` sends the last answer to your terminal's clipboard (OSC 52, which your
  terminal has to allow), `/quit`. A choice the agent does not offer says so: today
  it keeps background processes and shows a plan only when it was started with
  those features on (`NEORE_AGENT_ARMS`).
- **Writing.** Enter sends, Alt-Enter or Ctrl-J starts a new line, a paste stays
  one message, also when it arrives with a pause in it. A message sent while the agent works waits its turn; Up takes it
  back. Cancelling a turn, or one that fails, puts what waited back in the message.
- **Leaving.** Ctrl-C cancels the turn and keeps the session, a second one stops the
  agent (exit 130). With no turn, Ctrl-C twice or Ctrl-D leaves (exit 0; 1 when the
  agent had stopped by itself). SIGTERM exits 143, a hang-up 129. An agent that does
  not stop is ended by force after 8 seconds, or at once by another Ctrl-C or signal. Ctrl-Z suspends
  the view while the agent goes on, `fg` comes back. The terminal is given back in
  all of these and after a crash; only `kill -9` cannot (`reset` helps then).
- **What it keeps.** `code-history.jsonl` (your messages) and `code-sessions.jsonl`
  (the ids, folders and first words of your sessions) in the config folder of the
  CLI, mode `0600`. A message that holds one of your keys, or something shaped like
  a password or a key, is not written, and neither is one that starts with a space.
  That is a guess by shape: a secret that looks like ordinary words is not
  recognised. The conversations themselves are kept by the agent, for 30 days.
- **Terminals.** Colour follows `NO_COLOR`, `TERM` and your background; every state is
  also said in words. It works from 40 columns. Over a slow line only what changed
  is sent, and less often. For a screen reader use `--plain`.

## Develop

```bash
pnpm build:packages                     # once per checkout: the CLI bundles `@neore/ai`, which `tsc` and `build` read from its dist
pnpm --filter @neore/cli test           # resolves `@neore/ai/organization-policy` to its source (vitest.config.ts), no build needed
pnpm --filter @neore/cli build          # packem, development build -> dist/bin.js
node apps/cli/dist/bin.js doctor
pnpm --filter @neore/cli build:prod
```

Run it against a local stack: start `pnpm dev`, sign in to the app, create a key
in Settings, then `neore login --api-url http://localhost:8788`.

## Test and lint

```bash
pnpm --filter @neore/cli test           # vitest; src/cli.test.ts fakes fetch, no network; src/code/tui/app.test.ts runs the program on a pseudo-terminal
pnpm --filter @neore/cli lint:types
pnpm --filter @neore/cli lint:eslint
pnpm lint:oxfmt   # from the repository root: formatting is checked repo-wide
```

`neore` is private (`"private": true`) and requires Node 22.15 or later.
