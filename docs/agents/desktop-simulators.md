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
- **Another emulator on the same port.** An emulator's id is its port, and copying a build takes long enough for one to end and another to start. `adb devices -l` names each
  connection by a number, and `adb -t <number>` reaches that connection or nothing, whatever is on the port by then. It is on every command, `install` and the picture included, and also
  tells a restart: the emulator connects anew. The numbers begin again when the `adb` server does, so a command for the device's shell also compares
  `/proc/sys/kernel/random/boot_id`, in the same line. That one is no proof of a new start: it lies in memory, and an emulator that wakes from a saved state (Quick Boot, the
  default) brings back the one it was saved with. It tells two different emulators apart, except copies of one virtual device woken from one saved state. If a device's shell
  may not read it, the number is enough. An `adb` too old to give numbers (before Platform-Tools 28) leaves `boot_id` alone, with a gap of one call before an `install`. With neither, or
  with no name, agents are refused, the window says why, and the person uses the device as before. The name of the virtual device was considered as a third sign: it adds
  nothing the number does not hold. A simulator's id is its own for good, so there the plan alone holds the time of its start.
- **The `adb` server.** Any use of `adb` starts a server on port 5037 of this computer that outlives it. Every program here can reach it, an agent's command with the network on too, and through
  it a phone that is plugged in and allowed debugging, past every question. A server of our own on a private socket was considered: two servers take phones from
  each other. So where there is none, Neore starts it itself (`adb nodaemon server`) as its own child, and at quit ends that process and nothing else. No
  `adb` command runs before it answers, for up to 15 seconds: one that finds no server starts another, which nobody would end. If it never answers, the window and the agent are told so. `kill-server` is never sent: it
  reaches whichever server is there, and ours may have ended and another program's taken its place. If Neore crashes, the server stays, and the next run takes it for somebody else's.
- **A phone that calls itself `emulator-5554`** has another kernel.
- **A picture that claims to be 100,000 by 100,000** is judged by its header. The one decoder in the main process is Chromium's, for pictures for an agent; the
  live view decodes in the sandboxed page.
- **What is replaced.** A build replaces an installed app with the same id, with that app's data in reach. The question names the id and says so. The name is read from the
  listed files through their open handles, and once more from the copy that is installed: a folder swapped for the moment of the reading showed one app and installed another. A build of the wrong kind is refused before anybody is asked.
- **Who reads the build before anybody agreed.** `aapt2` did, and `plutil` for iOS: native parsers, outside the agents' sandbox, on a file an agent wrote. The core's sandbox could run them
  without network and writes, but it is made for the agents' commands, exists on two systems of three, and would need a call of its own through the addon. A strict reader for the one name takes some 400 lines of
  TypeScript (`app-id.ts`), with a bound on every read and no memory to corrupt; only the unpacking is native (Node's zlib, with a limit). The danger moves to a name
  that this reader and the device read differently, and a file can be made for that. So it takes the one form the build tools write, to the letter, and answers everything else with
  "cannot tell", which the question then says. It never passes over what looks odd: a review built files with a tab in a tag, a `>` in a text, a second `Resources/Info.plist`, a name whose
  length is written in the long form, one at an odd offset, and an archive comment that leads to a second list of files, and each had two names. All are cases in `app-id.test.ts`.
- **The system has the last word.** After the person agreed and before the install, the system's own reader is asked about Neore's copy, and another id than the one in the question is refused:
  `plutil` on a Mac, and `aapt2` where the SDK has its build tools. **Without the build tools nobody is asked for an `.apk`** (they come with Android Studio, and not with the bare command
  line tools), and the strict reader stands alone. `plutil` reads the one `Info.plist` at the top and does not know that `NSBundle` prefers one in `Resources/`: only our reader refuses that. Where the question said
  "cannot tell" there is nothing to compare.
- **How the reader was compared** (macOS 27.3): on the property lists of 330 apps in three forms, 989 of 990 gave the id `plutil` gives, one "cannot tell", none another. On 4,500 lists broken at random and with the tricks above, whenever it named
  an app, `plutil` and `NSBundle` named the same or could not read the file at all; the reader before it was fooled by five in 900. Two published `.apk` files were read right. The Android side was not compared with Android's own reader, which
  this Mac does not have.
- **Letters that look alike.** With the flags `i` and `u` together, `\w` and `[a-z]` take the Kelvin sign and the long s. Ids are matched without `i`.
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
  emulator, start, watch, tap, type (`it's 5% off`), swipe, press Home, install and launch a build, turn the device, stop, restart it between the question and the answer, quit and see that port 5037 is closed (and that `adb nodaemon server` runs as a child until then), check that `adb devices -l` gives a `transport_id` and that `adb -t` takes it for `shell`, `exec-out` and `install`; the iOS part with and without AXe.
