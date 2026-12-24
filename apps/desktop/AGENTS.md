# DESKTOP SHELL KNOWLEDGE BASE

## INVARIANTS

- **Native shell** (`apps/desktop`, Electron 45) loads the deployed app from a
  BUILD-TIME `NEORE_SITE_URL` and exposes `window.neoreNative` only on that origin,
  through a sandboxed preload; every IPC handler checks the sender's
  origin in the main process. Device execution sits behind `packages/device-core`. The web side is `apps/web/src/lib/native/bridge.ts`,
  a no-op outside the shell — call `notifyNative` from any long-running flow. Its `path` (an in-app path a click opens,
  checked in `notifier.ts`: one leading `/`, same origin once resolved, handed over by `takePendingNavigate`), `dedupeKey` (shown once; the legacy `tag` still counts when it is absent) and `alwaysShow`
  (over a focused window) are the page's to choose; show every shell notice through `notifier.ts`, never a bare `Notification` (a click does nothing).
  Google sign-in goes through the system browser on the EXTENSION grant (redirect
  `neore://auth/callback`, opt-in in `TRUSTED_EXTENSION_REDIRECT_URIS`) and ends
  at `/api/auth/client-grant/cookie`, which sets the normal session cookie — do
  not add a second grant system. See its README. **Terminal** (`apps/desktop/src/terminal/`) is the user's
  own interactive shell, outside the device sandbox, so it has NO site-facing
  channel: its window (`terminal-window/`, own preload and in-memory session that
  cancels every request but `file:`) is the only sender `index.ts` admits, and the
  page never names the folder or the shell. The PTY runs in a utility-process host
  (`terminal-host.cjs`), never in main: `RunAsNode` is fused off in packaged builds,
  so a `child_process.fork` of the app would relaunch Neore. `node-pty` 1.1.0 ships
  the macOS `spawn-helper` WITHOUT the execute bit (the first spawn is `posix_spawnp failed`):
  `after-pack.cjs` fixes the packaged copy before signing, `spawn-helper.ts` a
  checkout, and `npmRebuild: false` keeps electron-builder from rebuilding it for the
  runner's arch alone (node-pty prefers `build/Release` over the right prebuild).
  Nothing about a terminal is stored: scrollback is xterm's buffer in the window
  (`scrollback.ts`), main and host hold counters and one batch. Quit signals every shell synchronously (`killNow`). OSC 52 (`window/osc52.ts`) is write-only: the `?` query is dropped unanswered, so a program can never read the clipboard. A program's copy has its own channel (`programCopy`), apart from the user's manual copy: every shell, local or on a server, is refused until the user allows that shell in the window (`allowProgramCopy`); the grant is the granted `session` in `Entry` memory only and ends with that shell, a reload or the window, so a reconnect asks again. The question has its own row in the page (`copy-prompt.ts`, never the notice slot): it keeps the latest refused text and writes it once the grant is accepted, and an unanswered prompt lapses and asks again. **Find** (`window/find-bar.ts`, `@xterm/addon-search`; ⌘F, Ctrl+Shift+F elsewhere, since Ctrl+F is the shell's own): searches the window's buffer only; the typed text lives in the bar's input and never reaches the main process, a log or storage, and closing the bar clears it. No match counts or highlights, because those need xterm's proposed API, which stays off (`allowProposedApi: false`).

- **Registry installs** (`apps/desktop/src/acp/{registry,install}.ts`, `device-core/src/acp_install.rs`):
  the desktop reads the ACP registry (`cdn.agentclientprotocol.com/registry/v1/latest/registry.json`) only when
  the local window searches. A `binary` download is installable only with a published `sha256`, which the schema
  makes OPTIONAL (`npx`/`uvx` entries never have one). The window names an id and
  version; the main process takes archive, checksum and command from its own snapshot and words the native
  consent itself. Rust hashes, unpacks (no links, no `..`) and records the pin; there is no update path, by design.
  **npm (`npx`) entries** install pinned to the exact registry version, with the package index's integrity read BEFORE
  the consent and shown as the index's word (trust on first use). The core hashes the installed folder and re-hashes
  it before EVERY start; it refuses on a mismatch, so do not add a start path that skips `acp_spawn_plan`. Detail
  (trash, locks, what the check does not cover): `packages/device-core/README.md`.

- **Desktop dictation** (`apps/desktop/src/dictation/`, desktop-dictation.md S2) is off until the settings
  switch turns it on (`DEFAULT_SETTINGS.enabled: false`); off, no shortcut is registered.
  Hold `CommandOrControl+Shift+D` (`Y` on Windows arm64, `hold.ts`): a `dictation` window opens in its OWN in-memory session (`webRequest` cancels
  everything but its own files, so it has no network), captures 16 kHz mono in the page and sends chunks to the main
  process, which keeps them in memory and writes a WAV to the stdin of a pinned `whisper-cli` (whisper.cpp v1.9.5,
  `scripts/build-dictation-helper.mjs`; static, Metal embedded on Apple Silicon; not offered on Intel Macs, `catalog.ts#SUPPORTED`). Audio never touches disk.
  Non-obvious: `-f -` prints NOTHING without `-otxt` (upstream turns the output name into stdout and drops the segment
  callback), and the default language is `en`, so pass `-l auto`. **`globalShortcut` reports presses only**, so the
  release is the key-up the focused dictation window sees (`before-input-event`), with blur, a second press (ignored while
  the OS is repeating a held key), Escape and a 60 s cap as the other ends. The microphone policy is ONE function
  (`dictation/permissions.ts`) installed on the default session and on the window's: Chromium asks the check handler
  first WITHOUT a `mediaType`, so a check names no kind and only the request (`mediaTypes` exactly `["audio"]`) is the
  audio gate. The model (574 MB on Apple Silicon, else 488 MB) downloads in the main process after a confirm dialog,
  hashed while streaming, renamed into place only on a match. **`getUserMedia` with `--use-fake-device-for-media-stream`
  hangs in a sandboxed shell and on a Mac without a usable audio service**, so the e2e feeds audio through the page's own
  preload bridge; `NEORE_E2E_MICROPHONE=1` uses the (fake) microphone, and `NEORE_WHISPER_CLI` / `_MODEL` / `_CLIP` run
  a real recogniser.

- **Agent sign-in** (`apps/desktop/src/acp/sign-in.ts`): Neore keeps no agent credential. The
  state is the agent's answer to `session/new` on a short-lived connection with no prompt (`AUTH_REQUIRED` = signed out),
  opened in ONE stable folder per agent under `<userData>/acp-sign-in/`: some agents keep a record per folder, so a fresh
  folder per check would add one each time. Sign-out is the agent's own `logout`, after its open sessions end. Never
  sign a real account in or out in a test: Claude keeps its credential in the macOS Keychain, so an empty HOME isolates nothing. A requested start that fails with `AgentSignedOutError` posts the code `agent_signed_out` (`HostPoster.agentSignedOut`, `requested-start.ts`) so the web can say so; the agent's own text stays local. **Link sign-in** (`AgentSignIn.start`, local window only): the agent's own `authenticate` on a connection that is never a session's (`withAgent`'s `request` handler is the opt-in and also advertises `elicitation.url`); only `agent` methods with no secret marker are offered, and `terminal` ones are left for the agent's own terminal. The `elicitation/create` URL comes from the agent and is untrusted: `sign-in-link.ts` keeps plain `https` only, the window shows the host first and the address as text, and the window names an agent and a method id, never a link, so main opens only the link it holds, on the click (`openLink`, a failure logs no address). A form is declined. No start-step timeout: a method may open the browser on this computer and send no link. Success is a fresh check on a new process, never `authenticate` returning.
  **Provider terms**: Neore never reads, relays or stores a login code or token (Anthropic bars third parties from
  collecting or intermediating Claude credentials; Google bars Antigravity OAuth outside its runtime). A login that needs
  a pasted code is finished in the agent's own terminal; nothing writes to a login's stdin. `acp/no-credential-access.test.ts`
  pins the credential stores and endpoints out of every source file. `CLAUDE_CODE_ENTRYPOINT=neore` stays: an honest label.
  Agents appear by plain-text name only: no provider logo and no registry icon (Anthropic bars its names and logos as part of
  a product feature). An agent for Google's Antigravity runs only as Google's unmodified binary, for one person.

- **Offline cold start** is the SITE's service worker, not the shell: `apps/web/public/offline-shell-sw.js` keeps
  `/offline-shell` (root route only, rendered for nobody: the root `beforeLoad` never reads the session on that path,
  `apps/web/src/lib/root-before-load.ts`) per build revision, revalidated every 30 min of online use, and answers an
  Electron GET navigation the network FAILED with it (a 5xx is passed through), else `offline.html`: never an older
  revision's shell, whose precached chunks are gone. Only `activate` prunes other revisions. The cached response keeps
  its own CSP header, whose nonce matches its HTML. It only helps after one online run, and only for route chunks that
  run loaded (`bundle-assets`). Detection is `Electron/` in the worker's user agent: keep the default user agent. The recovery page stays for a first run.

- **Keep-awake during host turns** (`acp/keep-awake.ts`): one `powerSaveBlocker` while any host session is `busy`; a blocker that throws never fails a turn (`docs/agents/desktop-keep-awake.md`).
- **Quit** (`quit-guard.ts`): a real quit asks only while something runs (`onRunningWork`, `terminal/busy.ts`, where a failed or slow check reads as idle), default "Keep running"; never on a system shutdown or a signal (`quitOnSignals`: after `ready`, or Electron's one-shot handler overwrites it). New long-running local work must be added to that probe. A `before-quit` listener must do nothing when `event.defaultPrevented`. An update installs on quit; a future `quitAndInstall` must ask BEFORE it is called.
- **Open a thread's folder** (`open-folder.ts`, `open-targets.ts`, capability `open-folder`): the page names ids (computer, folder id, target id), never a path, program or argument. The shell finds the path in its own consents, re-checks realpath, and starts only editors from its fixed table. A paired server's folder opens only in an editor's remote mode (VS Code), through the ssh host that stands for it; the file manager never opens a server's folder. **File checkpoints** (`acp/checkpoints/`, the folder's `checkpoints` switch, `LOCAL_CHANNEL.checkpointsDelete`, `checkpointsInterrupted` and `checkpointsResume` for a restore the app stopped in): recorded around every turn of a session on this computer's own folder while the switch is on (`AgentSession.recordBefore` after the turn starts and before the agent hears the prompt, `recordAfter` before the turn ends; one `Checkpoints` and one lock per root, `rootBusy`, `holdHooks`) and a signed `acp_restore` answered through `checkpoints/answer.ts` (protocol 9); every change to the folder goes through the Rust writer, and detail is in `docs/agents/device-core.md`.

- **Move a thread into a worktree** (`acp/move/`, `acp_move`; detail: `docs/agents/device-core.md`): plan and apply copy uncommitted work through the core only, register the worktree before the first copy, and undo what the call made on any failure; the project folder is never written. `AcpManager.holdForMove` keeps turns out meanwhile.
- **MCP servers from other agents' config files** (`device/mcp-import.ts`, detail: `docs/agents/device-core.md`): the page asks over its own relay channel (`DEVICE_CHANNEL.mcpImport`, `hostLocal.mcpImport`, capability `mcp-import`), never a signed call; only `isMainWindow`, only while the local window's switch is on (off by default, off by a pairing or unpair), one question at a time. A native dialog names every file whole before Rust opens any ("Allow for this session" is only the first accepted one's label; every question still asks). The rows are ticked in the LOCAL window, the page gets `{ name, protocol, url }` of the ticked ones, and cancel, a closed window, a changed setting or a 10-minute expiry give `[]`. **The files of an open thread** (`host-files/index.ts`, `hostLocal.hostFiles`, capability `host-files`) ride the same sender rule: a signed ticket and a relative path only, the core's checks (session open, folder's switch on in the local window) first, one native "Allow for this session" per folder per app run (Cancel sticks until restart), a rate limit, and a local audit line in `files-view.log`; bytes go back in the IPC reply and nowhere else. **Command servers** in the same files are a separate path with no page channel: `device/mcp-commands.ts` over `LOCAL_CHANNEL.mcpCommands*` (device window only), user-level files only, each ticked server confirmed with its exact command line and tier before the core writes it to the local settings; the page never reads a command or a variable value (`docs/agents/device-core.md`).

- **Account guidance beside a send** (`acp/context-frame.ts`, `acp_send` `context`; off until the `device` window's switch turns it on, per computer and per server; reasoning: `docs/agents/desktop-account-guidance.md`):
  - **Framing**: the agent gets TWO prompt blocks, the framed guidance (fixed preamble, a 24-hex fence token that is not in the text) and then the typed text; the turn, the observer, the posted `turn_start` and the saved message stay the typed text alone.
  - **Receipts and pairing**: the only disk copy is the held send's signed envelope. `HostCommands.outcomeOf` answers a known call from its receipt BEFORE the core's fresh `context_off`; a call carries the core's `guidanceEpoch` for its own target and is dropped at dispatch if it moved (off and on, pairing, unpair; not another target's switch). Pairing and unpair run in turn (`exclusive`), and an unpair guards (`unpairing`) and drains first.
  - **Opt-out**: held sends that carry guidance are withdrawn and their turns fail (`EarlySends.withdrawContext`, awaited; a failed log write stays pending, and so does the startup recovery (a log that could not be read counts as unchecked: `verifyLog` reads it again) or a restart's refusal, and any blocks switching on; removing a server withdraws its held sends first); a held send is judged again as its session opens (the switch, and the consent epoch it was accepted under); a send already queued behind a running turn keeps the guidance it was accepted with.
  - **Diagnostics**: a session that holds guidance (sent, or `guidanceMayBeHeld` on resume or fork) reports failures in the app's words, never the agent's text or stderr; nothing promises the agent does not quote guidance in a reply.
  - **Imports**: `FrameFilter` takes every whole frame out of replayed user text, wherever it starts (exact token, guidance within 64 KiB in bytes that does not hold its token); a turn that is only a frame gives its slot back.

- **Window look** (`appearance.ts`, `app-menu.ts`, `menu-delivery.ts`; the event order is in their headers): site windows
  start hidden. Never a bare `show()` on an unrevealed window (`maximize()` shows one on Windows and Linux): reveal through
  `bringForward`, which applies the saved maximized state. A window closed before its reveal stays hidden until
  `bringForward`. An unrequested reveal (main window at launch) uses `showInactive`; a window the user opened is shown with
  `focusOnReveal`. A failed load reveals at the recovery page's `did-finish-load` (`ready-to-show` fires once).
  Vibrancy needs a fully transparent `backgroundColor`. The live accent event is `accent-color-changed` on Windows and Linux; macOS needs `subscribeNotification("AppleColorPreferencesChangedNotification")`.
  The pre-paint fill follows `<userData>/appearance.json`. Menu commands wait for the page's `menu-commands-ready` (per document); 2 s after a load without it, New Chat opens a NEW site window and the rest is dropped. ⌘N is `registerAccelerator: false`: the site binds it.
- **Right-click menu** (`context-menu.ts`, set in `guardSiteWindow`): only while the window shows the site. The open actions (browser, mail app) need the CLICKED frame to pass `isTrustedUrl`; a link in a sandboxed preview can only be copied. The openers keep their own scheme checks.
- **Copy file** (`copy-file.ts`, capability `copy-file`): the page's URL and name are untrusted: site or backend origin only, no cookies, no redirect. The folder is emptied at the start and quit of the lock holder alone, and a copy is marked as downloaded (`docs/agents/desktop-copy-file.md`).

- **A prompt typed on this computer, and a file-event hook's** (`acp/manager.ts#sendLocal`, `acp/hooks/runner.ts`): asks the backend
  about a fork of the chat (`POST /hosts/fork-hold`, also for a session whose open is not answered yet) and reserves the session as taking a
  turn for the whole question, so a fork start cannot copy it meanwhile. A hook hands `send` a `prepare` step, not a prompt: it re-reads and
  re-hashes the hooks file and judges the trigger (turn generation, 2-minute deadline, approval, event kind, glob) AFTER the answer, with no
  wait before the send. A refusal that is certain not to have reached the agent is a `PromptNotSentError` and gives the trigger's rate-limit
  marks back; a failure that may have is only logged and the marks stay. The interval starts at delivery, not at the first attempt. A clear answer carries a reservation of the chat against a fork (`ForkHoldReserved`): `sendLocal` keeps it, here and on the backend, until the backend has recorded the turn's start (`turnStartPosted`: `AgentSession.send` returns before that post goes out, and a short turn can be over first), then gives it back, not awaited. A prompt refused before the agent gives it back at once, and while that post is still retrying the reservation is renewed on the backend every `forkRenewMs` (20 s; the first one timed from the clear answer, the lease being 30 s) and a start post that never succeeds is cut off after `forkTurnPostMs` (2 minutes, the same bound as a held hook trigger). A refused renewal (the backend lost the reservation) only ends the renewals; the local wait goes on. A release that fails is only left to lapse (30 s, backend). The `prepare` step has a 10 s deadline (`forkPrepareMs`) because that lease is 30 s: a build that outlasts it is refused as `ForkHeldError`, so the prompt is never handed over after the lease may have lapsed. The `prepare` step's elapsed time is also measured from the clear answer (a timer alone can lose the race to a build that already finished), and prompts typed here are handed over one at a time per session, in submission order. A Stop outdates every prompt still waiting for its answer (the session's submission epoch; those are not in its queue), and a prompt that has to queue behind a running turn is asked about again, with a new reservation, when its turn comes: a refusal there is logged and the prompt is not sent. A refused prompt that was typed (not a hook's) is also kept in the manager (last 5 per session) and read by the window as `SessionSnapshot.refused` on the existing `acpSession` call; the window (`RefusedPrompts`, `prompt-drafts.ts`, `prompt-submit.ts`) shows a fixed message and puts the text back, before anything typed since, once per refusal (each has the manager's `at`; the first snapshot of a session marks only refusals from before the window started, so a reload does not bring an old one back, while one that came after the start is restored even from a first snapshot), and never sends it. A Stop that drops a typed prompt still waiting in the session's queue keeps it the same way (`onDropped`). The box is shared by every session, but each session keeps its own draft (`PromptDrafts`, told the open session by `select`): what is typed in one is never shown in, merged into or sent from another, a refusal goes into the draft of the session it came from (open or not) and an edit made after it stays that session's. A held file-event trigger is released at its 2-minute deadline even while its hooks-file read hangs. The release cancels its response body unread.

- **A form question from an agent** (`acp/question.ts`, `session.ts#onElicitation`, `device/window/question-card.ts`, `elicitation/create` in form mode; detail: `docs/agents/device-core.md`): offered only by a session connection (`elicitation.form`; the sign-in connection keeps `url` alone, imports and probes offer neither). A form that asks for a secret (only a text field by any secret word, a number by PIN and one-time-code words, never a choice or a yes or no; the message only where it asks) is answered `decline` and one that cannot be posed as it is or answered by nobody `cancel`, both told to the backend as `question_refused` and never shown; every cap counts UTF-16 units; the agent's keys never leave this process (ids `f0`..., choices as indexes). The core takes the answer (window or `acp_answer`, first wins); the answers go to the agent and the backend's turn post and to no log, receipt or file here.
