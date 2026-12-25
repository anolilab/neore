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
- **At its real size.** Each question first sends the cursor to the far corner and asks there. A window smaller than the system
  says (a serial line, a wrong `stty`) would cut the rows of a drawing it still confirms; the view is then laid out again.
- **Quiet.** The keys answer 700 ms after the last input and after each page was confirmed, whichever is later. One clock for
  the whole program (`Quiet`), since what disturbs it happens between requests too: a held key repeats faster than that once it
  repeats, and before it repeats for the first time (up to 2 s on some keyboards) the 2.5 s after an allow hold. The pieces of a
  paste, marked or not, start it again. The time after each page also covers a multiplexer, which answers for itself.
- **Why not a word to type.** Typing a word shown on the screen would stop the same things and one more: a lone Ctrl-Y in a
  paste, after 700 ms of silence. It costs four keys on every command, and people who type a word fifty times a day stop
  reading. The chord with the clock was kept; `Quiet` is the place to change it.
- **Character for character.** The first version laid the request out like any text, and a terminal draws several characters as
  one: some letters take in what follows them (U+0D4E), Korean parts and marks pile up, and a long one was cut to be drawn at
  all. A command could so hide its second half. Now `reveal` spells out everything that is not one visible character, or a
  letter with at most three marks, and spells a `<U+` that was there before, so its result can be turned back into the text.
  `widestCells` puts each character of that in exactly one cell, with the most room any terminal gives it: with automatic wrap
  off, a row wider than expected would lose its end. `isDrawnWhole` then holds each row against what would be sent to the
  terminal, and a row that differs refuses the request. The property test draws random texts of the worst characters at four
  widths and puts the rows together again.
- **Thai, Lao and Korean.** Not everything that is drawn as one is a trick. A Thai or Lao letter with the vowel behind it (`ทำ`),
  letters with marks, Indic letters that join, and a Korean syllable of today written in its parts (macOS file names) are shown as
  they are: in the worst terminal their parts stand beside each other. What is still spelled out, though harmless: older Korean
  syllables, flags and emoji of several parts, and letters with more than three marks. A Korean vowel or final on its own is spelled
  out because some terminals draw it as nothing.
- **Work the agent chooses.** Written out, nested data is indented and grows with the square of its depth: 30 KB took 26 seconds and
  over a gigabyte. `whyNotShown` refuses more than 32 levels and too much text before anything is written out, and `Collector` counts
  what is past the limit without cleaning or laying it out. The line client asks the same question.
- **As it was sent.** A number too large to be read exactly, a key with invisible characters in it and a second way to allow it
  once refuse the request. A part in an unexpected form (an old text that is no text, a state that is no state) is shown as data,
  and the agent's allow option is shown whole when it is anything but the plain one (name `Allow once`, id `allow`, nothing else).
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
leader of an orphaned group is not stopped by the kernel, so the view returns by itself after 250 ms. An error nobody
caught gives the terminal back, is printed, and then takes the ordinary way out (`CodeApp.onCrash`). The commands of the agent run
in process groups of their own, so killing the agent would leave them running: it is asked to stop, and killed only when that
takes too long or when the process ends some other way (`exit`). No more frames are read, since the next one could fail the same way.

Leaving has two steps: `close` gives the terminal back at once, and `release` stops hearing the signals once the agent has
ended, which can take 8 seconds. In between a second signal ends the agent by force. A hang-up comes as a failed read, a failed
write and a signal, in any order: together they count once.

An agent has ended when its process has, and not when its output has: a process it left behind can hold that open for good, so it
is read for one second more (`DRAIN_MS`, `process.ts`; the line client too).

## Pastes

A paste stays a paste until its end mark. When it stalls for 3 seconds what has arrived is shown, and Ctrl-C ends it; otherwise it
ends after 30 more seconds of silence. In the meantime an Enter in it is a line break and sends nothing. A terminal that marks no
paste sends lines as typed ones: there an Enter is a line break only when more text came in the same read.

## Size

The transcript lays out only the blocks on the screen and those it passes when it moves (`TranscriptView`), and keeps the rows of
200 of them. Before, a session of 10 million characters was laid out whole at every new width, which took seconds.

## With the real agent

`tui/host.test.ts` runs the program with a built `neore-host` and a scripted model server on this computer:

```bash
(cd packages/device-core && cargo build --no-default-features --features agent --bin neore-host)
NEORE_HOST_BIN=$PWD/packages/device-core/target/debug/neore-host \
    pnpm --filter @neore/cli exec vitest run src/code/tui/host.test.ts
```
