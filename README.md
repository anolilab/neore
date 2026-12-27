<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/hero-narrow.svg">
  <source media="(max-width: 1279px)" srcset="docs/images/readme/hero-mid.svg">
  <img align="top" src="docs/images/readme/hero.svg" alt="Go to bed. It’s done.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="left" src="docs/images/readme/start.svg" alt="">
</picture>

# Neore

A chat app for many AI models, with agents that can work on your own computer and ask before they act.

[Docs](docs/index.mdx) · [Set it up](#set-it-up) · [Take part](#take-part)

<br clear="all">

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="left" src="docs/images/readme/split.svg" alt="">
</picture>
<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/join.svg" alt="">
</picture>

## Where it runs

[In the browser](docs/chat.mdx), as a web app

[On your desktop](docs/devices.mdx), macOS, Windows or Linux

[On your phone](apps/mobile/README.md), iOS and Android, still early

[Beside any page](apps/browser-extension/README.md), Chrome and Firefox

[In your messenger](docs/messenger.mdx), Telegram, Slack or Discord

[In your terminal](apps/cli/README.md), with `neore`

[In your own code](docs/api.mdx), through the public API

<br clear="all">

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-chats.svg" alt="">
</picture>

## Every chat in one list

Chats with a model, chats with an agent on your computer and chats in a project sit side by side. The ones that wait for
you come first.

<br clear="all">

<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/chats-narrow.svg">
  <img align="top" width="100%" src="docs/images/readme/chats.svg" alt="The Neore app. The list on the left starts with a chat that needs approval. The open chat plans a product launch.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-models.svg" alt="">
</picture>

## Pick a model for each chat

Choose a model when you start a chat, and a different one for the next. Twelve makers are in the list, and you can add
your own keys.

<br clear="all">

<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/models-narrow.svg">
  <img align="top" width="100%" src="docs/images/readme/models.svg" alt="Twelve model makers, each on its own band of colour: OpenAI, Anthropic, Google, Qwen, DeepSeek, Mistral, Z.ai, Moonshot, MiniMax, xAI, Meta and Cohere.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-approval.svg" alt="">
</picture>

## It asks before it acts

With the desktop app, the assistant can use the folders you share, run shell commands and call MCP servers on
[your own computer](docs/devices.mdx). A window there shows what is about to run. Neither the web page nor Neore's servers
can answer for you.

<br clear="all">

<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/approval-narrow.svg">
  <img align="top" width="100%" src="docs/images/readme/approval.svg" alt="The approval window on your computer. It asks: Allow shell_run? It shows the command, with the buttons Deny, Always allow this tool, and Allow once.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-day.svg" alt="">
</picture>

## It runs while you are away

A [trigger](docs/triggers.mdx) starts a new chat and lets the assistant work through it on its own. Fire it on a schedule,
from a webhook, when a web page changes, or when a chat gets a reply.

<br clear="all">

<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/day-narrow.svg">
  <img align="top" width="100%" src="docs/images/readme/day.svg" alt="8:00, every day. The 24 hours of a day are thin lines, and the one at 8:00 is wide open.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-answer.svg" alt="">
</picture>

## Answer from your phone

When an agent needs your approval, your phone gets an alert with Approve and Deny. For a command on your computer it
offers only Deny, because you should read the command first.

<br clear="all">

<picture>
  <source media="(max-width: 543px)" srcset="docs/images/readme/answer-narrow.svg">
  <img align="top" width="100%" src="docs/images/readme/answer.svg" alt="A phone with an alert from Neore for the tool searchDocs, and the buttons Approve and Deny.">
</picture>

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-agents.svg" alt="">
</picture>

## Coding agents on your own computer

Claude Code, Codex, Gemini CLI, GitHub Copilot and others from the
[agent registry](docs/devices.mdx#coding-agents-on-a-computer) work in the folders you share, on macOS and Linux. Their
chats are in the same list as all the others.

- **[A branch for every chat](docs/devices.mdx#give-each-chat-its-own-copy-of-the-repository).** With worktrees on, two agents in one repository do not get in each other's way. A week after you archive a chat its worktree goes, but only if nothing in it would be lost.
- **[Comments on the diff](docs/devices.mdx#what-changed-after-your-review).** Every reply keeps what it changed. Mark a line, write what is wrong, and the agent gets it.
- **[A way back](docs/devices.mdx#keep-copies-of-your-files-for-each-turn).** With checkpoints on, your files are copied before and after each turn, and you can restore them.
- **[From the laptop to the desktop](docs/devices.mdx#continue-a-chat-on-another-computer).** A chat can go on at another of your computers and take its unfinished work along.
- **[Servers](docs/devices.mdx#coding-agents-on-a-computer).** Add one over SSH, and its chats show up beside the others.
- **[After a restart](docs/devices.mdx#when-the-app-on-your-computer-stops).** Agents stop when the desktop app stops. The chat stays, and your next message goes on in the same folder.

<br clear="all">

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/run-more.svg" alt="">
</picture>

## Also in Neore

- **[Memory](docs/memory.mdx).** It remembers facts from your chats. When one changes, the new fact replaces the old one.
- **[Knowledge base](docs/knowledge-base.mdx).** Upload PDF, DOCX, TXT or Markdown files, and it searches them while it answers.
- **[Cloud coding agents](docs/coding-agents.mdx).** Claude Code or OpenAI Codex changes a repository in a cloud sandbox and shows you the diff.
- **[Pull requests that start work](docs/triggers.mdx#provider-presets).** A new pull request on GitHub or GitLab can start a chat.
- **[Search](docs/chat.mdx#chat-search-and-filtering).** Look through every chat and its messages, also for an exact phrase in quotes.
- **[Sharing](docs/chat.mdx).** Invite people by email to read, write or manage a chat, or make a public link you can revoke.
- **[Voice](docs/voice.mdx), [workflows](docs/workflows.mdx) and [skills](docs/skills.mdx).** The [docs](docs/index.mdx) cover the rest.

<br clear="all">

<picture>
  <source media="(max-width: 1279px)" srcset="docs/images/readme/none.svg">
  <img align="right" src="docs/images/readme/end.svg" alt="">
</picture>

## Take part

[Contribute](.github/CONTRIBUTING.md)

[Report a bug](https://github.com/anolilab/neore/issues/new?template=bug_report.yml)

[Ask for a feature](https://github.com/anolilab/neore/issues/new?template=feature_request.yml)

[Code of conduct](.github/CODE_OF_CONDUCT.md)

[Security](SECURITY.md)

[Sponsor](https://github.com/sponsors/prisis)

[License](LICENSE.md)

<br clear="all">

## Set it up

You need Node.js (the version in `.nvmrc`), pnpm 12, and at least one AI provider key, for example from OpenRouter. You
also need the Rust toolchain, because the first backend start builds one Worker from Rust:

```bash
rustup target add wasm32-unknown-unknown
cargo install worker-build --version 0.9.0 --locked
```

Then set up and start the app:

```bash
pnpm install
pnpm dev:setup   # local keys and env files
pnpm dev:chat    # backend, web app, gateway
```

Open <http://localhost:5173>.

<details>
<summary><strong>Prerequisites, layout, scripts and deployment</strong></summary>

### Prerequisites

- **Node.js**, the version pinned in `.nvmrc`.
- **pnpm 12**, pinned through `packageManager` in `package.json`.
- **Rust toolchain**, for the `document-parser` Worker. Skip it if `services/document-parser/build/` already exists.
- At least one AI provider key to get replies.

### Repository layout

```text
apps/
├── web/                # Main web app (TanStack Start, React)
├── desktop/            # Electron shell around the deployed web app
├── mobile/             # Expo / React Native app for iOS and Android
├── browser-extension/  # Browser extension (CRXJS + React)
└── cli/                # `neore` command line client for the public v1 API
backend/                # Lunora backend: Durable Object shards, D1, R2, Better Auth
packages/
├── ai/                 # Model registry, prompts, design presets, tool definitions
├── chat-ui/            # Chat primitives (composer, thread)
├── client-runtime/     # Framework-free client runtime shared by web and mobile
├── device-core/        # Rust core of device execution, `neore-host`
├── device-core-node/   # N-API addon around device-core for the Electron shell
├── service-sdk/        # Typed clients for the Workers services
└── ui/                 # Base UI component library
services/               # Workers: llm-gateway, browser-renderer, embeddings,
                        #   nsfw-checker (Hono), document-parser (Rust)
docs/                   # User-facing documentation
```

### Running one part

| Service     | URL                   |
| ----------- | --------------------- |
| Web app     | http://localhost:5173 |
| Backend     | http://localhost:8788 |
| LLM gateway | http://localhost:8787 |

Use `pnpm dev:app`, `pnpm dev:backend` or `pnpm dev:llm-gateway` to run one part on its own. The backend runs as a
daemon that outlives its terminal, so stop it with `cd backend && ./node_modules/.bin/lunora dev stop`.

### Configuration

Templates live next to the code that reads them:

- `backend/.dev.vars.example`: backend secrets and provider keys
- `apps/web/.env.example`: web app build-time variables (`VITE_*`)
- `services/llm-gateway/.env.example` and `packages/ai/.env.example`: gateway and model settings

`pnpm dev:setup` fills in the required local values. Anything you add by hand stays in the git-ignored `.dev.vars` and
`.env` files. Never commit them. For local development the backend needs only the core variables (auth secret,
encryption key, site URL). Email, OAuth, storage and tool API keys have development stubs and are optional.

### Scripts

| Command                        | What it does                                                       |
| ------------------------------ | ------------------------------------------------------------------ |
| `pnpm dev:setup`               | First-time setup: keys and env files                               |
| `pnpm dev:chat`                | Backend, web app and LLM gateway together                          |
| `pnpm build:packages`          | Build all shared packages                                          |
| `pnpm build:chat`              | Build the web app                                                  |
| `pnpm lint`                    | ESLint, oxlint, format and dedupe checks, in parallel              |
| `pnpm lint:types`              | TypeScript checks (run separately; `lint` does not include types)  |
| `pnpm lint:eslint:fix`         | Fix ESLint issues                                                  |
| `pnpm lint:oxfmt:fix`          | Fix formatting                                                     |
| `pnpm lint:secrets`            | Scan for committed secrets                                         |
| `pnpm env:generate-encryption` | Generate an encryption key                                         |
| `pnpm clean`                   | Remove build artifacts and `node_modules`                          |

Tests run through the task runner: `pnpm vis run test` for everything, or `pnpm test` inside a single project
directory.

### Deployment

Deployment is handled by [Alchemy](https://alchemy.run) (`alchemy.run.ts`) and runs in CI. Local deploys are for
maintainers only:

```bash
DEPLOY_ENV=preview pnpm run deploy
```

Use `pnpm run deploy`, not a bare `pnpm deploy`: since pnpm 11 a script named `deploy` shadows pnpm's built-in command.

### Tech stack

- **Web**: TanStack Start, React 19, Tailwind CSS v4, TanStack Router and Query
- **Backend**: Lunora on Cloudflare Workers (Durable Object shards, D1, R2, live queries)
- **Auth**: Better Auth, served by the backend
- **AI**: Multiple providers routed through the LLM gateway
- **Services**: Hono and Rust Workers (document parsing, browser rendering, moderation, embeddings)
- **Infrastructure**: Cloudflare Workers, D1, R2, Vectorize, Queues; deployed with Alchemy
- **Monorepo**: pnpm workspaces with the vis task runner

### Brand and README pictures

The brand is described in [`docs/brand`](docs/brand/README.md). The pictures on this page are drawn as HTML in
`docs/brand/art.html`. Change them there and run `docs/brand/render.sh`.

</details>

## License

Neore is licensed under the **Functional Source License, Version 1.1, ALv2 Future License** (FSL-1.1-ALv2), see
[LICENSE.md](LICENSE.md). It is source-available, not open source under the OSI definition. Individual packages may carry
their own license, so check the `package.json` in each directory.

Daniel Bannert's work is supported by the community on [GitHub Sponsors](https://github.com/sponsors/prisis). Neore is
built by [Daniel Bannert](https://github.com/prisis), who builds AI features and assistants for companies through
Anolilab: [AI services](https://anolilab.com/services/ai-services?utm_source=github&utm_medium=readme&utm_campaign=neore).
