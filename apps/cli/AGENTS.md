# CLI — RULES

`README.md` says what the CLI does. This is what a change to `neore code` must keep; the reasoning is in
[docs/agents/cli-terminal-ui.md](../../docs/agents/cli-terminal-ui.md).

- **A thin program**: no backend or web import, nothing installed beside `dist`. A library is a dev dependency that
  packem bundles; the full-screen view uses one (`get-east-asian-width`, cell widths).
- **Two faces, one agent**: `src/code/run.ts` picks the line client or `tui/app.ts`; both start the agent, hand it the
  keys (the first stdin line, nowhere else) and shake hands through `src/code/agent.ts`.
- **Everything from the agent is hostile**: its text, titles, model and process names, errors and log. Clean it with
  `clean`/`label` (reading) or `reveal` (deciding), and take the keys out (`Redactor`), before it is laid out.
- **One way to the terminal**: rows go through `Screen.draw` and `encodeLine`. The only other bytes are the fixed ones in
  `terminal.ts` and `screen.ts`. Do not write to `stdout` or `stderr` while the view is open.
- **The margin is ours**: every transcript row starts with two cells only we write (`transcript-view.ts`), what a tool
  wrote stands two further in, and a note (`Conversation.note`) never holds a word of the agent's.
- **The permission view** (`permission-view.ts`): shows every field or refuses; every row must have been confirmed by the
  terminal (`questions.ts`) before Ctrl-Y counts; a key pressed early, held down or bundled with other input never counts.
  Lay the agent's lines out with `widestCells`, so none ends outside the screen. No "always", no way to allow everything.
- **Linear on hostile text**: no pattern that backtracks over a long run (`text.ts`, `markdown.ts`), and a bound on
  everything kept (`conversation.ts`). `text.test.ts` has the inputs that used to be slow.
- **Modes**: whatever `ENTER` switches on, `LEAVE` switches off, on every way out (`terminal.ts`).
- **Files**: only through `tui/store.ts` (0600, no link followed, `hasSecret` first).
- **Tests**: pure parts beside their file; `tui/app.test.ts` drives the real program on a pseudo-terminal and waits for
  what is on the screen, never for a time; `tui/host.test.ts` does it with a built `neore-host` (`NEORE_HOST_BIN`).
