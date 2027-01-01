# Keep-awake during host turns

The reasoning behind the rule in `apps/desktop/AGENTS.md` ("Keep-awake during host turns", `src/keep-awake.ts`).

One `powerSaveBlocker` of the kind `prevent-app-suspension` is held while any host session of this app is `busy`, on this computer
and on every SSH server. The system stays awake and the display may sleep, so a long agent turn is not cut off by the computer
suspending.

Each `AcpManager` reports through the one `SleepLock`, from its session change callback (not the debounced timer) and in `killAll`,
so a turn that ends between two timer ticks still releases the lock. A blocker that throws is logged and never fails a turn: staying
awake is a convenience, not a condition of the work.

## Working on with the lid closed

The sleep lock above does not cover the lid: closing it suspends the computer whatever an app holds. `src/lid-awake/` does, for a
person who switches it on in the device window. It is fed by the same `SleepLock` reports, and holds only while the switch is on,
a turn is busy, the laptop is on mains and the switch is younger than `LID_LIMIT_MS`. A turn that waits for the person is busy too.
It stays 30 seconds past the last turn (`LID_LINGER_MS`): a session is idle before its turn's end has reached the account, and
letting go of a shut laptop suspends it at once. Queued prompts keep a session busy, so there is no gap between them.

The switch is never stored. It is off after a restart and after the limit, so nobody finds a months-old choice still in force, and
macOS asks for the password only at the moment the person flips it. The limit counts from the switch-on, so a chain of runs cannot
stretch it; the app also counts it on the monotonic clock, so a clock set back cannot either. A setting left on outlives the app and a closed laptop can overheat, so each system has to end the hold by itself.

- **Linux.** A `systemd-inhibit` child holds `handle-lid-switch` (block). logind always honours it (`LidSwitchIgnoreInhibited` is about
  the `sleep` and `idle` locks), polkit gives it to an active local session without a prompt, and nothing is written. The command
  under the lock is a `timeout`ed shell script on a pipe from the app: the kernel closes the pipe however the app dies. It also
  reads the power source itself, so an app that hangs cannot keep the lock on battery. While the lid is
  shut logind keeps rechecking it, so letting go suspends. A desktop that holds the same lock and acts on the lid itself (KDE's power
  manager does) ignores other programs' locks, so the switch refuses while another program holds it. A `sleep` lock would reach such
  a desktop, but it would also refuse the person's own Suspend. Electron reports no power-source events on Linux, so
  `/sys/class/power_supply` is read every 5 seconds.
- **macOS is not offered yet**: it was never run on a Mac. `NEORE_LID_AWAKE_MAC=1` in the app's environment offers it for that
  test; the start repairs a left-behind setting also without it. Only `pmset disablesleep` keeps a shut Mac awake, and only root
  may set it. Switching on starts one root shell script through the system's admin prompt (`osascript … with administrator
  privileges`), in an empty environment. It installs nothing, takes no command from the app beyond whether two files are there,
  writes no file, and ends with the switch, the app or the limit. It restores only what it set itself.
  Two facts shape it (Apple's `pmset`, `powerd` and XNU sources): `pmset` writes a preference and exits 0 also when that failed, and
  `powerd` hands it to the kernel afterwards. So a write is read back with `pmset -g`, and only `"SleepDisabled"` on
  `IOPMrootDomain` (`ioreg`) says what the Mac does: `pmset sleepnow` is refused until it reads `No`, and the window says it holds
  only once it reads `Yes` and the script is listed by `ps`. A script killed without warning leaves the setting: a marker written
  before the prompt makes the next start ask, through the same prompt, to restore it, and Cancel answers that for good. A prompt
  for each run was not an option.
- **Windows is not offered.** Closing the lid is a stored power plan value (`LIDACTION`); power requests end on lid close. Putting the
  value survives a killed helper. Not settled from the documentation: whether writing it needs elevation, and whether putting it
  back sleeps a laptop that is already shut. Until it does, unplugging could leave a shut laptop running, so offering Windows needs
  a way to read the lid's state and put the computer to sleep.
