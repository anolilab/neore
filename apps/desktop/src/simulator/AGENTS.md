# DESKTOP SIMULATOR WINDOW KNOWLEDGE BASE

The iOS simulators and Android emulators of this computer: a local window where the person starts, watches, uses and stops one, and signed
calls with which an agent does the same after a question. Reasoning, and what was checked: `docs/agents/desktop-simulators.md`.

## INVARIANTS

- **Everything a device or a tool says is hostile**: names, labels, screens, output. It is shown as text (`shown`), its size and time are
  bounded, and no message of ours quotes it (`SimulatorError`). What parses it takes time in proportion to its length: no regular expression
  over a whole answer.
- **A tool is a program by its absolute path with a list of arguments** (`run-tool.ts`), never a line of shell, with a clean environment, a
  deadline and a cap. `tools.ts` looks only where installers put them, and never in a folder shared with agents: these tools run outside the
  agents' sandbox.
- **`adb shell` runs a shell ON the device.** What goes there is a number of ours, a word of a fixed list, a checked package name, or text
  through `typeCommands`, which quotes ASCII and refuses the rest.
- **Never a phone**: an `adb` serial has to be `emulator-<port>` and the device has to run on the emulator's kernel. Never `all` or `booted`
  for `simctl`: an id of its form.
- **Never the `simctl` inside Xcode.** It is a script that opens an installer with a password question when Xcode was updated. `ios.ts` asks
  `xcodebuild -checkFirstLaunchStatus` first and starts Apple's own copy (`SIMCTL`).
- **iOS touches need AXe**, which the person has or not; Neore never installs it, and says "can only be looked at" without it, in the window
  and to the agent. Do not drive the person's mouse instead.
- **A device is one of a list just read** (`Simulators.find`), and an emulator's id is only its port. Two things hold a call to one device, and both are in the plan:
  `transport`, the number `adb` gave the connection (`adb -t`, on every command, `install` too), and `boot`, which the device's shell checks in the same line
  (`onlyOn`), since those numbers begin anew with the `adb` server. `boot` is NOT new at each start (a saved state brings it back). A device with neither, or
  without a name, has `noAgents`: refused to agents, open to the person. A new command goes through `adb` with the device, not with its serial.
- **An emulator that was started here is `changing`** until it says its name (`AndroidEmulators.starting`), or the person starts it twice. It has
  another id once it runs, so the window follows what was chosen by its name.
- **The `adb` server** is reachable by every program on this computer, phones on a cable with it. Neore starts it as a child of its
  own, waits until it answers (or says that it does not: `adb` alone would leave one behind), and ends that child alone, never `kill-server`, which reaches
  whoever's is there (`adb-server.ts`). The switch says that it runs.
- **The site has no channel here.** Only the window's page (own preload, own in-memory session that loads its own files alone) reaches
  `SIMULATOR_CHANNEL`; every handler checks `isOwnFrame`, and `window-input.ts` reads what it sends field by field.
- **Pictures are pulled**: the page asks for the next when the last is drawn, and main gives none while the window is hidden. They are decoded in
  the page; main decodes only what an agent is given, after `readPicture` judged the size in the header.
- **An agent's call** (`agent-simulators.ts`; the core's half: `packages/device-core/src/{simulator_call,panel_call,engine/panel}.rs`) goes the
  browser panel's way: `describe` words what it WOULD do and changes nothing, `run` does that by its token, once. Its own switch in the device
  window, off by default, off again with a pairing or an unpair. Every call asks, looking too.
    - Places are pixels of the picture THIS chat was last given. Every tap and swipe is worded with what the device's accessibility tree has there now,
      and no step is done when one of them has changed; for all but the first step the words say that the screen may be another by then.
      A tree too long to read whole names nothing: what lies on top comes last.
    - Every question that is answered with a picture says that it goes to the model (`TO_MODEL`). An agent's picture is taken for it (`freshPicture`).
    - `guard` runs before every step: the person took the device, or the call was cancelled. An agent never starts or stops a device.
    - A build comes from a copy of our own (`build-copy.ts`), made from open handles that are the files the person was asked about (`readListed`: any
      reader of a build goes through it, never through the path). The id in the question is read again from the copy, and another one is refused.
    - No tool parses a build before the person agreed: `app-id.ts` reads the id, strictly: only the form the build tools write, anything else is "cannot
      tell" (never pass over what looks odd, the system may read it). After that the system's own reader gets our copy (`holdsApp`), and another id is refused.
    - **An app in an iOS simulator is a program on the Mac, outside every sandbox.** Installing and starting one says so; keep that.
- The picture goes to the chat as the browser tool's does (`backend/lunora/devices/AGENTS.md`), at most 58,000 characters: an answer is cut at
  64 KiB, and a picture cut short is none.

## TESTS

`pnpm --filter @neore/desktop exec playwright test e2e/simulator.spec.ts` runs the real app with programs of the test's own as `adb` and `emulator`.
Before a release, once by hand with a real emulator and a real simulator (the list is in the reference).
