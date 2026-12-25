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
- **The permission view** (`permission-view.ts`): nothing between what is asked and what is shown may shorten, drop or change
  a character. `reveal` can be undone, `widestCells` puts every character in one cell, and a request that a row cannot hold
  whole (`isDrawnWhole`), or that was changed by reading it, is refused. The property test there says so: extend its alphabet.
- **An answer is meant**: every page confirmed by the terminal at its real size (`questions.ts`), then a quiet moment
  (`Quiet`: any input starts it again, an allow makes it longer). No "always", no way to allow everything.
- **What is cut says so**: a label, a title, a block, a list. `clean` first, then the `Redactor`, never the other way (`readable`).
- **Linear on hostile text**: no pattern that backtracks over a long run (`text.ts`, `markdown.ts`), and a bound on
  everything kept (`conversation.ts`). `text.test.ts` has the inputs that used to be slow.
- **Modes and signals**: whatever `ENTER` switches on, `LEAVE` switches off, on every way out (`terminal.ts`). The signals are
  heard until the agent has ended (`release`): it never outlives the CLI. After a crash too it is asked to stop first, since only
  it can end the commands it runs.
- **Files**: only through `tui/store.ts` (0600, no link followed, `hasSecret` first).
- **Tests**: pure parts beside their file; `tui/app.test.ts` drives the real program on a pseudo-terminal and waits for
  what is on the screen, never for a time; `tui/host.test.ts` does it with a built `neore-host` (`NEORE_HOST_BIN`).
