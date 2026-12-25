# Desktop simulator window

Code: `apps/desktop/src/simulator/`. The rules are in its `AGENTS.md`; this is the reasoning and what was checked (Xcode 27.3, December 2026).

## Why it is built this way

- **iOS touches.** `simctl` and `devicectl` have no command for a touch. Xcode 27 has one, behind `xcrun mcpbridge` (the tools
  `DeviceInteractionStartSession` and `DeviceInteractionSynthesize`), but Xcode lets a program use it only after the person approves that program in Xcode, or with
  `sudo xcrun mcp-server approve`, and an unsigned one for 24 hours at a time; it works through Xcode's own session and is described nowhere but in
  its own prompt text. It is the way to go once it can be tried on a Mac that is set up for it. Apple's private frameworks are not used. So touches go
  through AXe when the person has it (`/opt/homebrew/bin/axe` or `/usr/local/bin/axe`), whose commands and units are documented. Another program has the
  same name (an accessibility checker), so the file is asked for the help of `tap` before it is believed.
- **The `simctl` inside Xcode is a trap.** It is a shell script that compares versions and runs `xcodebuild -runFirstLaunch` when the installed framework is older:
  that opens the system's question for an administrator password, and the call hangs until it is answered. Seen on a Mac whose Xcode had just been
  updated; even `simctl help` does it. `xcodebuild -checkFirstLaunchStatus` answers 69 then, and changes nothing. The framework's own
  `simctl` never installs anything, and lists devices on such a Mac; it is still not used until Xcode is ready, since the two versions may not fit.
- **Which Xcode.** `xcode-select` may point at the command line tools while Xcode is installed, and then `xcrun simctl` finds nothing. So the folder is looked
  for by the simulator platform in it, and handed to the tools as `DEVELOPER_DIR`.
- **Places.** An agent counts on the picture it was given, which is smaller than the screen; both sizes are kept, and a place becomes a share of the
  screen. AXe counts in points of the screen as it is turned now: a picture of another shape means that it was turned meanwhile, and nothing is sent.
- **Pictures** are PNG, one after the other. Several pictures a second are enough to use an app, and a slow device or window is never behind. A video stream would need a decoder and
  a process that goes on by itself.
- **Starting an emulator** opens no window of its own (`-no-window`): its screen is here. It goes on when Neore quits, as a simulator does, so nothing is
  lost and the quit guard has nothing to ask. Its first moments are watched: one that ends at once could not start.
- **What an agent may not do**: start or stop a device (that is the person's), send a text to a phone, choose a device by a name.

## As an attacker

- **An app on the screen** names its buttons. The name is in quotes, with invisible and direction-changing characters shown as what they are, and
  what is at every tap is compared before the first step, whatever that step is: an agent that put a key press in front would otherwise switch the
  comparison off. What a later tap finds after the steps before it cannot be known, so the words say what is there now and that it may be another by then. A text of megabytes made
  the first parser slow (two regular expressions with quadratic time); the tree is now split once and has a cap. Past the cap nothing is named, because the tree lists what lies on top last. The kind of a thing is a
  word of our own list: on iOS an app chooses it, and it stands outside the quotes.
- **An agent with a shared folder** could put its own `adb` in an SDK there, which Neore would start outside the sandbox: a tool in, or reached through, a
  shared folder is not used. It could change the build after the question, swap it for a link, or swap a folder on the way: the files are listed with device,
  inode, size and both times when the person is asked, opened without following links, compared through the open handle before and after the copy, and
  only the copy is installed. The time of the last change of a file's record cannot be set back by the agent. Links in a build are refused.
- **An agent's text**: `'; reboot; $(id)` is typed, not run. `%s` is a space to `input text`, so a `%s` of the text's own is parted.
- **Another emulator on the same port.** An emulator's id is its port, and copying a build takes long enough for one to end and another to start. The kernel makes a new
  `boot_id` at each start; it is in the plan, and a command for the device's shell first compares it, in the same line, so nothing can come between.
  `adb install` is a command of `adb`, so it is asked right before: what is left is the moment between the two calls. A simulator's id is its own for good, so
  there the plan alone holds the time of its start.
- **The `adb` server.** Any use of `adb` starts a server on port 5037 of this computer that outlives it. Every program here can reach it, an agent's command with the network on too, and through
  it a phone that is plugged in and allowed debugging, past every question. A server of our own on a private socket was considered: two servers take phones from
  each other. So the one that Neore started is stopped when Neore quits, one that was there before is left alone, and the switch says that it runs. If Neore crashes, it stays, and the
  next run takes it for somebody else's.
- **A phone that calls itself `emulator-5554`** has another kernel.
- **A picture that claims to be 100,000 by 100,000** is judged by its header. The one decoder in the main process is Chromium's, for pictures for an agent; the
  live view decodes in the sandboxed page.
- **What is replaced.** A build replaces an installed app with the same id, with that app's data in reach. The question names the id, read by `aapt2` or `plutil` after the files were listed, and
  says so. A build of the wrong kind is refused before anybody is asked.
- **iOS apps run on the Mac.** The simulator shuts an app in no more than any program of the person's. An agent that may write a folder and install from it can
  run native code with the person's rights once they agree, so both questions say that in plain words.
- **What is typed** goes to AXe over its standard input. `adb` has no such way: the text is in its arguments, where other programs of the same person can read
  it for a moment.
- **The tools' own words** may hold paths and names. They reach neither the agent, the window nor a log.

## Rollout

The backend goes first. One from before `kind: "simulator"` refuses a computer's whole tool list over it, and the computer then has no tools in any chat. So the
desktop leaves these tools out until the page, which comes with the backend, names the kind (`NEWER_TOOL_KINDS` in `apps/web/src/lib/native/device-bridge.ts`; the core's
`manifest_taken_by`). The next new kind goes the same way.

## Checked

- `e2e/simulator.spec.ts`, a real Electron with programs of the test's own as the SDK: start, live picture, tap, type, stop, no phone shown; no picture while
  the window is hidden; an agent's look, tap, changed button, install from the copy, another emulator on the port, and the person taking over with no agent at work; an emulator that takes
  its time to start; the `adb` server gone after the quit; no bridge on the site.
- On a real Mac: the Xcode that is not ready (above), `simctl list -j`, and the syntax of `simctl io`, `boot`, `shutdown`, `install` and `launch` from its own help.
- **Not yet with a real device**: that Mac had no simulator runtime and no Android SDK. Before a release, by hand: with a throwaway simulator and an
  emulator, start, watch, tap, type (`it's 5% off`), swipe, press Home, install and launch a build, turn the device, stop, restart it between the question and the answer, quit and see that port 5037 is closed; the iOS part with and without AXe.
