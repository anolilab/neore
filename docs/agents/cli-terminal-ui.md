# THE FULL-SCREEN VIEW OF `neore code`

The reasoning behind the rules in `apps/cli/AGENTS.md`. What it does for the person is in `apps/cli/README.md`.

## Shape

`tui/app.ts` is the only part with effects. It turns input, agent frames and signals into state, and state into a frame:

| Part                                                  | Holds                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------- |
| `text.ts`, `style.ts`, `markdown.ts`                  | cleaning, widths, wrapping, colour, the bytes of one row            |
| `keys.ts`, `composer.ts`, `commands.ts`               | what the terminal sends, the message being written, slash commands  |
| `conversation.ts`, `transcript-view.ts`               | a session as blocks, and the blocks as rows with a margin           |
| `permission-view.ts`, `panel.ts`, `view.ts`           | the three screens: a question, a list, the ordinary one             |
| `screen.ts`, `questions.ts`, `terminal.ts`            | drawing what changed, asking the terminal, modes and signals        |
| `store.ts`, `git-branch.ts`, `processes.ts`           | the two files it keeps, the branch, the rows of the process list    |

**Why no UI library.** The renderer is about 100 lines (rows compared, a scrolled region, absolute positions). What the
permission view needs, a proof that a row was on the screen and rows that cannot spill, is not something the common
libraries offer, and each would add a tree of packages to a program that installs none. The one thing worth taking is the
table of wide characters: `get-east-asian-width` has no dependencies and was in the lockfile already. Its version is in the
`cli` catalog and packem bundles it. `node-pty` and `@xterm/headless` are for the tests, at the versions the desktop pins.

## Permission

The line client is safe because of its gutter, its type-ahead rule and its size limit. The view keeps all three and adds
what a screen that is redrawn needs:

- **Confirmed by the terminal.** After each drawing the app moves the cursor to a place no other open question uses and asks
  for it (`ESC[6n`). A terminal answers in order, so the answer proves that the drawing before it was processed, over any
  latency, and a key that comes before the answer was pressed at an older screen. The place names the question: an answer
  that was on its way during a suspend matches nothing. An answer that is lost is asked for again after 3 seconds.
- **Read to its end.** Only confirmed rows count, and only in one piece from the first row, so jumping to the end does not
  help. The place reached is counted in characters, so a resize keeps it.
- **Settled.** The keys answer 700 ms after the request was first confirmed, and a press before that starts the time again:
  a held Ctrl-Y (keys repeat about every 30 ms) that allowed one request never allows the next. It also covers a multiplexer,
  which answers for itself before the person's own terminal has drawn anything.
- **Chords.** Ctrl-Y and Ctrl-N are not typed in prose, and an allow that arrives in one read with anything else is ignored.
- **Nothing off the edge.** Terminals disagree on the width of ambiguous characters, emoji with a skin colour and flags. With
  automatic wrap off, a row wider than expected would lose its end. The agent's lines are therefore laid out with the most
  room any terminal gives a character (`widestCells`), and a wrapped line has no number on its other rows.
- **A terminal that never answers** gets the line client: `run` asks once before it starts the agent.

What it cannot do: tell a person that a letter is Cyrillic and not Latin. It says when a request has right-to-left letters,
which a terminal may show in another order.

## Sessions

The agent can load a session (`session/load`) and has no way to list them, so the ids are kept here, with the folder and the
first words. A load is refused as "not found" once the agent has let the session go (30 days): the entry is then removed.
A session opened in this run stays open in the agent, which refuses to load it a second time, so the view keeps its blocks and
turns back to them.

The plan and the background processes are behind the agent's arms (`NEORE_AGENT_ARMS`, `packages/device-core/src/agent/AGENTS.md`).
The CLI sets no arm: it shows a plan when one arrives and offers `/processes` when the handshake says so.

## Signals

Raw mode turns Ctrl-C and Ctrl-Z into bytes; the signals still arrive from outside. A suspend leaves the screen, puts the
default action of SIGTSTP back and sends it to the whole process group, as the terminal itself would. A program that is the
leader of an orphaned group is not stopped by the kernel, so the view returns by itself after 250 ms. An error nobody caught
gives the terminal back in `uncaughtExceptionMonitor`, before Node prints the error.

## With the real agent

`tui/host.test.ts` runs the program with a built `neore-host` and a scripted model server on this computer:

```bash
(cd packages/device-core && cargo build --no-default-features --features agent --bin neore-host)
NEORE_HOST_BIN=$PWD/packages/device-core/target/debug/neore-host \
    pnpm --filter @neore/cli exec vitest run src/code/tui/host.test.ts
```
