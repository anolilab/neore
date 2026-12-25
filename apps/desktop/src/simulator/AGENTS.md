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
- **A device is one of a list just read** (`Simulators.find`). An emulator's id is its port, so `run` compares the name too.
- **The site has no channel here.** Only the window's page (own preload, own in-memory session that loads its own files alone) reaches
  `SIMULATOR_CHANNEL`; every handler checks `isOwnFrame`, and `window-input.ts` reads what it sends field by field.
- **Pictures are pulled**: the page asks for the next when the last is drawn, and main gives none while the window is hidden. They are decoded in
  the page; main decodes only what an agent is given, after `readPicture` judged the size in the header.
- **An agent's call** (`agent-simulators.ts`; the core's half: `packages/device-core/src/{simulator_call,panel_call,engine/panel}.rs`) goes the
  browser panel's way: `describe` words what it WOULD do and changes nothing, `run` does that by its token, once. Its own switch in the device
  window, off by default, off again with a pairing or an unpair. Every call asks, looking too.
    - Places are pixels of the picture THIS chat was last given. The first tap or swipe is worded with what the device's accessibility tree
      has there, and is not made when that has changed; for later ones the words say that the screen may be another by then.
    - `guard` runs before every step: the person took the device, or the call was cancelled. An agent never starts or stops a device.
    - A build comes from a copy of our own (`build-copy.ts`), made from open handles that are the files the person was asked about.
    - **An app in an iOS simulator is a program on the Mac, outside every sandbox.** Installing and starting one says so; keep that.
- The picture goes to the chat as the browser tool's does (`backend/lunora/devices/AGENTS.md`), at most 58,000 characters: an answer is cut at
  64 KiB, and a picture cut short is none.

## TESTS

`pnpm --filter @neore/desktop exec playwright test e2e/simulator.spec.ts` runs the real app with programs of the test's own as `adb` and `emulator`.
Before a release, once by hand with a real emulator and a real simulator (the list is in the reference).
