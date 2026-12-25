# Pages opened from a desktop terminal

Code: `apps/desktop/src/terminal/{open-page,page-request}.ts`, `terminal/window/page-prompt.ts`, `packages/device-core/src/ssh.rs#open_forward`.
The rules are in `apps/desktop/AGENTS.md`; this is the reasoning.

## Two ways to a page

- **A link the person clicks** in the terminal, with ⌘ or Ctrl, as in other terminals: a plain click selects text. The address that will be opened is shown on hover, because a
  program can print a link whose text is another address (OSC 8), or letters that only look like one.
- **A program that wants a browser** (`npm run dev -- --open`, a command line's sign-in). It finds one in `BROWSER`, which a local shell gets from us: a script
  that writes `ESC ] 7733 ; open ; <address> BEL` to its terminal. The window then asks, with the address, and the person opens it or not.

Both open in the browser panel when it is switched on, else in the system browser (`main.ts#openWebLink`). `http` and `https` only, and no address with a
name or password in it.

## Why it is a question

Anything that can print to a terminal can send that sequence: a file shown with `cat`, a server over SSH. So nothing opens by itself, one address is on
screen at a time and never changes under a click, and an answer in the first half second does not count. "Not in this shell" ends the asking.

## The script

- It is a shell script and a Node script in one. Vite and others start a `BROWSER` ending in `.js` with Node, and hand any other value on macOS to
  `open -a`, which only takes apps.
- It lies in a folder only the person can read, below the temporary folder on macOS and `~/.cache` on Linux, where the temporary
  folder is shared (and the one for the session may not run programs): tools split `BROWSER` at spaces, and the app's data folder has one on macOS. Each shell checks that the file is still the person's own.
- Outside our own terminal it does what the system would have done: another app started from the shell (`TERM_PROGRAM` is not ours), `tmux` or `screen`
  (they swallow the sequence), a job without a terminal, more than one argument, anything that is no web page.
- A `BROWSER` the person set stays. Windows has none: links work there.

## A shell on a server

`localhost` in it is the server. A click brings that port to this computer first: `host_forward` adds a forward to the ssh connection that is up
(`ssh -O forward -L 127.0.0.1:<here>:localhost:<there>`). It never connects, listens on `127.0.0.1`
alone, opens at most 8 ports of a server and closes them with the terminal's window. ssh says yes also where nothing answers or the server allows no
forwards, so the port is tried once before the page is opened.

The page opens as `127.0.0.1:<any port>`, never as `localhost` or on the server's port: a browser keeps cookies for a host whatever the port, and storage for
a host and port, so a server's page would share them with the person's own projects. A page that names its own `localhost` address breaks with that. While it is open every program of this computer can reach that port, as
with any forward made by hand.

`BROWSER` is not set on a server: ssh passes no variable on, and the terminal runs no command of ours there.

## Not verified

A Linux desktop, `fish` and PowerShell profiles that set `BROWSER` themselves, and a server whose `sshd` forbids forwarding.
